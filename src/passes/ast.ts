// docs/specs/passes/01-framework-fixes.md F8 — framework for stage B (the JS
// AST, `src/emit/ast.ts`'s `Stmt`/`Expr`), exactly as `tree.ts` is framework
// for stage A. May import `src/emit/ast.ts` and `src/emit/print.ts`; a rung
// itself never may (D12a) — anything a rung needs from the emitter belongs
// here, copied or wrapped, same rule `tree.ts` follows for stage A.
//
// This file also carries F1's stage-B driver: `applyAstPasses` mirrors
// `driver.ts`'s `applyPasses` at the granularity F1 specifies — a statement
// list, not a tree node — with a cheaper whole-function guard (`parses`
// once per pass, not the stage-A round-trip per site).
import { passTimingNow, recordPassTime } from "./timing.ts";
import vm from "node:vm";
import type { Diagnostic } from "../errors.ts";
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Expr, Stmt } from "../emit/ast.ts";
import { printParseCheckSource } from "../emit/print.ts";
import type { AbandonedRecord, AppliedRecord, CheckResult, Pass, PassContext } from "./types.ts";

// F8 gap (spec `docs/specs/passes/02-expr-rebuild.md`): a stage-B rung's
// `match`/`rewrite`/`check` signatures need to *name* `Stmt`/`Expr`, and
// `../../emit/ast.ts` is not on D12a's allowlist — only `../ast.ts` (this
// file) is. Without this re-export no stage-B rung could be typed at all.
export type { Expr, Param, Pattern, PatternElement, Stmt } from "../emit/ast.ts";
export { isNewObjectParentOf, p } from "../emit/ast.ts";
// Statement shape (one per-kind table of child lists and heads; review 2026-12-13 candidate 1).
export { childLists, childSlots, labelUses, mapChildLists } from "../emit/stmt-shape.ts";
import { jsxToCall } from "../emit/ast.ts";
export type { Slot, SlotField } from "../emit/stmt-shape.ts";

// docs/specs/passes/05-fn-naming.md §6 obligation 3 ("printing `before`, and
// printing `after` with the rename undone, is byte-identical — implement
// literally: `printProgram(before) === printProgram(renameIdent(after, to,
// from))`") needs `printProgram` itself, same D12a gap as the type re-export
// above: `../../emit/print.ts` is not on the allowlist, only this file is.
export { printProgram } from "../emit/print.ts";
export type { JsxAttr, JsxChild, JsxFactory } from "../emit/ast.ts";
export { jsxToCall } from "../emit/ast.ts";
export type { ClassMember } from "../emit/ast.ts";
// The traversal, list-structure and uses/liveness layer lives in ./ast-walk.ts
// (imports nothing from this file); the facade re-exports its public names.
export { classDefinitionParts, classParts, continuationAfter, defUse, deletedStoreLive, droppedExceptionLiveWrite, enclosingResumeBody, exceptionLiveDeletion, exceptionLiveRegisters, exprChildren, handlerEndsAbruptly, identUses, identUsesMany, isRegisterName, jsxParts, leavesEarly, liveOnEntry, mapExpr, mapExprChildren, mapPattern, mapStmts, newlyLiveOnEntry, noteRegisterUsesSplice, propParts, registerUses, registerUsesIfMemoised, renderComputedKey, sameFrameBody, spliceList, stmtLists, stmtRegisterUses, storeLiveAfter, walk, walkPattern } from "./ast-walk.ts";
export type { DefUse, IdentUses, Visitor } from "./ast-walk.ts";
import { classDefinitionParts, defUseWalk, exceptionLiveRegisters, identUses, isRegisterName, propParts, spliceList, stmtLists, walk, walkPattern } from "./ast-walk.ts";
import type { DefUse } from "./ast-walk.ts";

// ---------------------------------------------------------------------------
// Free names / parseability.
// ---------------------------------------------------------------------------

/** Names read or written anywhere in `stmts` (including nested `func`
 *  bodies, since a closure's captures matter to the caller) that are not
 *  themselves declared somewhere in `stmts` — `decl`/`init`/a `func`'s own
 *  name and parameters, or a `catch` binding. A conservative, whole-list
 *  approximation (no block scoping): good enough for "would introducing this
 *  name collide with something already free here", which is what a rung
 *  needs it for. */
export function freeNames(stmts: readonly Stmt[]): Set<string> {
  const used = new Set<string>();
  const bound = new Set<string>();
  walk(stmts, {
    expr: (e) => {
      if (e.k === "ident") used.add(e.name);
      else if (e.k === "func") {
        if (e.name !== null) bound.add(e.name);
        // F15: `param.init`'s idents (walked generically by `walk` below)
        // are free of the *outer* list this func node sits in — only the
        // param's own name is bound here.
        for (const param of e.params) bound.add(param.name);
      }
    },
    stmt: (s) => {
      if (s.k === "decl") for (const n of s.names) bound.add(n);
      else if (s.k === "init") bound.add(s.name);
      else if (s.k === "try") { if (s.param !== null) bound.add(s.param); }
      else if ((s.k === "for-in" || s.k === "for-of") && s.left.k === "ident") bound.add(s.left.name);
      else if (s.k === "func") {
        bound.add(s.name);
        for (const param of s.params) bound.add(param.name);
      }
    },
  });
  for (const b of bound) used.delete(b);
  return used;
}

/** The linear one-statement form of `parses(after)` plus "no new free name"
 *  (spec 29 section 12), re-exported here because a rung reaches the
 *  framework only through this file (D12a). */
export { checkOneStatementRewrite } from "./scoped-check.ts";

/** Exact structural identity of two AST values: the same own keys in the
 *  same order (undefined-valued ones included), `Object.is` on every
 *  primitive, recursively; shared subtrees short-circuit. Two such trees
 *  are indistinguishable to any pure function of their contents, so
 *  `identicalTree(a, b)` implies `printProgram(a) === printProgram(b)`:
 *  a rename checker's "undo prints byte-identically" obligation can skip
 *  both prints when it holds and fall back to printing when it does not
 *  (perf2-1130). Never looser than the print comparison it guards. */
export function identicalTree(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return Object.is(a, b);
  const arr = Array.isArray(a);
  if (arr !== Array.isArray(b) || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (arr) {
    const x = a as unknown[], y = b as unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!identicalTree(x[i], y[i])) return false;
    return true;
  }
  const kx = Object.keys(a), ky = Object.keys(b);
  if (kx.length !== ky.length) return false;
  for (let i = 0; i < kx.length; i++) {
    if (kx[i] !== ky[i]) return false;
    if (!identicalTree((a as Record<string, unknown>)[kx[i]!], (b as Record<string, unknown>)[kx[i]!])) return false;
  }
  return true;
}

/** `JSON.stringify(a) === JSON.stringify(b)`, without serialising the
 *  subtrees the two share by identity (a rewrite of one list keeps every
 *  other node object), which is most of a whole-function comparison. Falls
 *  back to stringifying wherever JSON's own rules (toJSON, non-finite
 *  numbers, undefined/function members) decide. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return JSON.stringify(a) === JSON.stringify(b);
  if ("toJSON" in a || "toJSON" in b) return JSON.stringify(a) === JSON.stringify(b);
  const arr = Array.isArray(a);
  if (arr !== Array.isArray(b)) return false;
  if (arr) {
    const x = a as unknown[], y = b as unknown[];
    if (x.length !== y.length) return false;
    const elem = (v: unknown): unknown => (v === undefined || typeof v === "function" || typeof v === "symbol" ? null : v);
    for (let i = 0; i < x.length; i++) if (!jsonEqual(elem(x[i]), elem(y[i]))) return false;
    return true;
  }
  const keep = (o: object): string[] => Object.keys(o).filter((k) => { const v = (o as Record<string, unknown>)[k]; return v !== undefined && typeof v !== "function" && typeof v !== "symbol"; });
  const kx = keep(a), ky = keep(b);
  if (kx.length !== ky.length) return false;
  for (let i = 0; i < kx.length; i++) {
    if (kx[i] !== ky[i]) return false;
    if (!jsonEqual((a as Record<string, unknown>)[kx[i]!], (b as Record<string, unknown>)[kx[i]!])) return false;
  }
  return true;
}

/** `true` when `stmts`, wrapped in a throwaway function so a bare
 *  `return`/`break`/`continue` is legal, is syntactically valid JavaScript. */
export function parses(stmts: readonly Stmt[]): boolean {
  // Memoised by list identity (statement lists are immutable): a pass's
  // checker and the driver's whole-function guard routinely ask about the
  // very same list, and each ask is a print plus a full JS parse.
  const memo = parsesMemo.get(stmts);
  if (memo !== undefined) return memo;
  let ok: boolean;
  try {
    // Byte-identical to `printProgram` of the same wrapper, with unchanged
    // statements' lines reused across calls (parseguard-1214).
    const src = printParseCheckSource(stmts);
    new vm.Script(src);
    ok = true;
  } catch {
    ok = false;
  }
  parsesMemo.set(stmts, ok);
  return ok;
}
const parsesMemo = new WeakMap<readonly Stmt[], boolean>();

/**
 * `parses(after)`, judged in the syntactic context `before` itself needs.
 * The driver offers every stmt list of a function, innermost first, so a
 * list can be a label/loop body that holds `break L0`/`continue L0` to a
 * label outside it, or a bare `break`/`continue` for an enclosing loop --
 * a fragment that never parses standalone. The context is derived from
 * `before` only: one enclosing statement per label `before` leaves to (a
 * labeled loop when some `continue` names it, else a labeled block), plus
 * one unlabeled `while (true)` iff `before` still does not parse without
 * it. That context is accepted only when `before` parses in it, so `after`
 * gains no label or loop `before` did not already sit inside.
 */
export function parsesInContextOf(before: readonly Stmt[], after: readonly Stmt[]): boolean {
  if (parses(after)) return true;
  const wrap = enclosingContext(before);
  return wrap !== null && parses(wrap(after));
}

/** `enclosingContext` depends on `before` alone, and a matcher that keeps
 *  re-offering one list (one candidate per statement in it) would otherwise
 *  re-derive -- and re-parse -- the same wrapper per candidate. */
const enclosingContextMemo = new WeakMap<readonly Stmt[], { readonly wrap: ((stmts: readonly Stmt[]) => readonly Stmt[]) | null }>();
function enclosingContext(before: readonly Stmt[]): ((stmts: readonly Stmt[]) => readonly Stmt[]) | null {
  let m = enclosingContextMemo.get(before);
  if (m === undefined) enclosingContextMemo.set(before, (m = { wrap: deriveEnclosingContext(before) }));
  return m.wrap;
}

function deriveEnclosingContext(before: readonly Stmt[]): ((stmts: readonly Stmt[]) => readonly Stmt[]) | null {
  const declared = new Set<string>();
  const broken = new Set<string>();
  const continued = new Set<string>();
  // Same-frame statements only (`stmtLists` skips function and class member
  // bodies): a label inside a method body (fixture 890's `get v() { L0: ...
  // }`) is not in scope for a `break L0` in this frame (classbase2-1213).
  for (const list of stmtLists(before)) {
    for (const s of list) {
      if (s.k === "labeled") declared.add(s.label);
      else if ((s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of") && s.label !== null) declared.add(s.label);
      else if (s.k === "break" && s.label !== null) broken.add(s.label);
      else if (s.k === "continue" && s.label !== null) continued.add(s.label);
    }
  }
  const free = [...new Set([...broken, ...continued])].filter((l) => !declared.has(l)).sort();
  const labels = (stmts: readonly Stmt[]): readonly Stmt[] =>
    free.reduce<readonly Stmt[]>((body, label) => [continued.has(label) ? { k: "while", label, body } : { k: "labeled", label, body }], stmts);
  const loop = (stmts: readonly Stmt[]): readonly Stmt[] => labels([{ k: "while", label: null, body: stmts }]);
  if (free.length > 0 && parses(labels(before))) return labels;
  if (parses(loop(before))) return loop;
  return null;
}

// ---------------------------------------------------------------------------
// Purity.
// ---------------------------------------------------------------------------

/** Literals, idents, `this`, and unary/binary/logical/cond built entirely
 *  from pure operands. Deliberately **not** `member` (getters), `call`,
 *  `new`, or `assign` — those may have side effects a caller must not fold
 *  away or reorder.
 *
 *  Also deliberately **not** pure regardless of operand purity: `in`
 *  (invokes a Proxy's `has` trap on its right operand — D14/§8, the
 *  02-proxy-trap-counting fixture) and `instanceof` (reads `.prototype` off
 *  its right operand, itself a `member` get that can be a Proxy `get` trap,
 *  and may delegate to a user `Symbol.hasInstance`), and unary `delete `
 *  (invokes a Proxy's `deleteProperty` trap). Every one of these can run
 *  arbitrary user code as an observable side effect even though the
 *  expression *looks* like a plain operator to the caller, so a caller must
 *  never fold, reorder past, or drop one just because its result goes
 *  unused — see `expr-rebuild/rewrite.ts`'s R1b dead-store rule, which uses
 *  `isPure` to decide whether it may delete a dead store outright instead of
 *  keeping it as a bare expression statement for its effect. */
export function isPure(e: Expr): boolean {
  switch (e.k) {
    case "lit":
    case "ident":
    case "this":
      return true;
    case "unary":
      return e.op !== "delete " && isPure(e.arg);
    case "bin":
      return e.op !== "in" && e.op !== "instanceof" && isPure(e.left) && isPure(e.right);
    case "logical":
      return isPure(e.left) && isPure(e.right);
    case "cond":
      return isPure(e.test) && isPure(e.then) && isPure(e.else);
    default:
      return false;
  }
}

/** `comment`/`decl` (no value at all), or an `expr` statement that is
 *  exactly an assignment of a pure value to a plain identifier. */
/**
 * hunt2-1214 (fixture 1010): may hoisting the pure register store
 * `reg = <pure>` above `crossed` (statements it commutes past) change what an
 * exception handler sees? Only when the function has an exception region,
 * something in `crossed` can throw (a non-pure value, or a computed member
 * key that is not pure), and `reg` is live into a handler/finalizer that
 * encloses `list` (`exceptionLiveRegisters`; an unknown `fnBody` counts as
 * live). On the normal path the hoist is invisible; on the throw edge the
 * handler would read the later value. `regions` is the CFG's exception
 * region list (`undefined` = unknown, treated as having handlers).
 */
export function hoistCrossesLiveThrow(fnBody: readonly Stmt[] | undefined, list: readonly Stmt[], crossed: readonly Stmt[], reg: string, regions: readonly unknown[] | undefined): boolean {
  if (Array.isArray(regions) && regions.length === 0) return false;
  const mayThrow = (st: Stmt): boolean => {
    if (st.k === "comment" || st.k === "decl") return false;
    if (st.k !== "expr" || st.expr.k !== "assign" || !isPure(st.expr.value)) return true;
    const t = st.expr.target;
    return t.k === "member" && (!isPure(t.obj) || (t.computed && !isPure(t.prop)));
  };
  if (!crossed.some(mayThrow)) return false;
  if (fnBody === undefined) return true;
  return exceptionLiveRegisters(fnBody, list).has(reg);
}

export function isPureStmt(s: Stmt): boolean {
  if (s.k === "comment" || s.k === "decl") return true;
  return s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && isPure(s.expr.value);
}

/** Where evaluating `e` (ECMAScript order: member object before key before
 *  the get; callee before arguments before the call; left before right)
 *  first meets an unconditional read of `reg`. `"found"` when everything
 *  evaluated before that read is unobservable — literals, non-global
 *  binding reads (collected in `names`), closure creation, and the
 *  operators `isPure` models as pure; `"pure"` when all of `e` is such and
 *  it never reads `reg`; otherwise `"impure"` (an effect comes first, or the
 *  read sits under a `&&`/`||`/`?:` branch). The predicate a rung uses
 *  before moving an impure `rX = E` into the one read of `rX` (spec 05
 *  section 7.4 evaluation-order rule; fix-jsx-read-order). */
export function firstReadOrder(e: Expr, reg: string, names: string[]): "found" | "pure" | "impure" {
  const seq = (parts: readonly Expr[]): "found" | "pure" | "impure" => {
    for (const p of parts) {
      const r = firstReadOrder(p, reg, names);
      if (r !== "pure") return r;
    }
    return "pure";
  };
  // `parts` evaluated in order, then an observable operation.
  const thenEffect = (parts: readonly Expr[]): "found" | "impure" => (seq(parts) === "found" ? "found" : "impure");
  switch (e.k) {
    case "lit":
    case "this":
    case "func":
      return "pure";
    case "ident":
      if (e.name === reg) return "found";
      if (e.global === true) return "impure";
      names.push(e.name);
      return "pure";
    case "member":
      return thenEffect(e.computed ? [e.obj, e.prop] : [e.obj]);
    case "call":
    case "new":
      // The emitter's own `Reflect.apply(F, T, [A…])` stands for the call
      // `F` with `this` `T`: the original evaluates no `Reflect.apply` read.
      if (e.k === "call" && e.callee.k === "member" && !e.callee.computed && e.callee.obj.k === "ident" && e.callee.obj.name === "Reflect" && e.callee.prop.k === "lit" && e.callee.prop.text === "apply" && e.args.length === 3 && e.args[2]!.k === "array" && !e.args[2]!.elements.some((x) => x.k === "spread")) {
        return thenEffect([e.args[0]!, e.args[1]!, ...e.args[2]!.elements]);
      }
      // Likewise the emitter's `Object.defineProperty(O, K, {…})` for a
      // `PutOwnByVal` define (constructs/770): no `Object` read either.
      if (emitterDefineValue(e) !== null && e.k === "call") {
        return thenEffect(e.args);
      }
      if (e.args.some((a) => a.k === "spread")) return thenEffect([e.callee]);
      return thenEffect([e.callee, ...e.args]);
    case "unary":
      return e.op === "delete " ? thenEffect([e.arg]) : firstReadOrder(e.arg, reg, names);
    case "bin": {
      const r = seq([e.left, e.right]);
      return r === "pure" && (e.op === "in" || e.op === "instanceof") ? "impure" : r;
    }
    case "logical": {
      const l = firstReadOrder(e.left, reg, names);
      if (l !== "pure") return l;
      return firstReadOrder(e.right, reg, names) === "pure" ? "pure" : "impure";
    }
    case "cond": {
      const t = firstReadOrder(e.test, reg, names);
      if (t !== "pure") return t;
      return firstReadOrder(e.then, reg, names) === "pure" && firstReadOrder(e.else, reg, names) === "pure" ? "pure" : "impure";
    }
    case "seq":
      return seq(e.exprs);
    case "array":
      if (e.elements.some((x) => x.k === "spread")) return "impure";
      return seq(e.elements);
    case "object": {
      const parts: Expr[] = [];
      for (const p of e.props) {
        if ("k" in p || p.computed || p.key === "__proto__") return "impure";
        parts.push(p.value);
      }
      return seq(parts);
    }
    case "assign":
      if (e.target.k === "ident" && isRegisterName(e.target.name)) return firstReadOrder(e.value, reg, names);
      if (e.target.k === "member") return thenEffect(e.target.computed ? [e.target.obj, e.target.prop, e.value] : [e.target.obj, e.value]);
      return thenEffect([e.value]);
    default:
      return "impure";
  }
}

// ---------------------------------------------------------------------------
// Helper-call recognition, by name, never by position.
// ---------------------------------------------------------------------------

/** `e` is `name(...)` — a call to one of `src/runtime/helpers.ts`'s
 *  `__hbc_*` prelude functions, recognised by the callee's *name*, never by
 *  its position in an expression (a rewrite may have moved it anywhere). */
export function isHelperCall(e: Expr, name: string): e is Expr & { readonly k: "call" } {
  return e.k === "call" && e.callee.k === "ident" && e.callee.name === name;
}

// ---------------------------------------------------------------------------
// Safe identifiers — copied from `src/emit/names.ts` (rungs may not import it).
// ---------------------------------------------------------------------------

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "await",
]);

/** A rung may introduce `name` as a plain identifier only if this holds. */
export function isSafeIdentifier(name: string): boolean {
  return IDENT_RE.test(name) && !RESERVED.has(name);
}

// ---------------------------------------------------------------------------
// §4.3 — the ordered effect sequence, and the expression-only check built on it.
// ---------------------------------------------------------------------------

export type Effect =
  | { readonly k: "call"; readonly callee: string; readonly arity: number; readonly guardDepth?: number }
  | { readonly k: "new"; readonly callee: string; readonly arity: number }
  | { readonly k: "member-write" }
  | { readonly k: "member-read"; readonly guardDepth?: number }
  | { readonly k: "delete" }
  | { readonly k: "throw" }
  | { readonly k: "return" }
  | { readonly k: "assign"; readonly name: string }
  /** F25-1 (docs/specs/passes/25-yield-async-recovery.md §2): a `yield`/
   *  `await` suspension. Observable, and never reorderable past anything. */
  | { readonly k: "suspend"; readonly kind: "yield" | "yield*" | "await" };

/**
 * F18 (docs/specs/passes/18-optional-chain.md §3/§6 item 2): how many
 * `?.` guards dominate `e`'s own read/call — the count of guarded links
 * (`optmember`/`optcall`) from `e` back to the chain's base, inclusive of
 * `e` itself. `0` for anything not sitting on top of an `optmember`/
 * `optcall` chain. This is what lets `effectSequence` tell "the getter ran
 * unconditionally" from "the getter ran behind one/two nullish checks" —
 * two effect sequences that are otherwise identical in order and shape but
 * differ in exactly this are *not* the same program (D14).
 */
function chainGuardDepth(e: Expr): number {
  switch (e.k) {
    case "optmember":
      return chainGuardDepth(e.obj) + 1;
    case "optcall":
      return chainGuardDepth(e.callee) + 1;
    case "member":
      return chainGuardDepth(e.obj);
    case "call":
      return chainGuardDepth(e.callee);
    default:
      return 0;
  }
}

/** A callee's shape for effect comparison: the property name for a member
 *  callee (the part that decides *what* gets called), the bare node kind
 *  otherwise — deliberately coarse, since a rewrite may fold `r5` into the
 *  expression that computed it without changing what is actually invoked. */
function calleeShape(e: Expr): string {
  return e.k === "member" || e.k === "optmember" ? (e.computed ? "member[computed]" : `member.${(e.prop as { readonly text: string }).text}`) : e.k;
}

/** `Reflect.apply`/`Reflect.construct` exactly as `src/emit/lower.ts` emits
 *  it for a call/construct instruction: an unmarked bare `Reflect` (a
 *  program's own `Reflect` reads as `globalThis.Reflect`, or `global: true`
 *  once global-access folded it). */
export function isEmitterReflectCallee(c: Expr): boolean {
  return c.k === "member" && !c.computed && c.obj.k === "ident" && c.obj.name === "Reflect" && c.obj.global !== true && c.prop.k === "lit" && (c.prop.text === "apply" || c.prop.text === "construct");
}

/** `Object.defineProperty(O, K, {value: V, writable: true, enumerable: true,
 *  configurable: true})` exactly as `src/emit/lower.ts` emits it for an
 *  enumerable `PutOwnByVal`/`DefineOwnByVal` (constructs/770): one define
 *  instruction, so like `Reflect.apply` its bare `Object` callee is no read
 *  the original performs. Returns the value expression, or null. */
export function emitterDefineValue(e: Expr): Expr | null {
  if (e.k !== "call" || e.args.length !== 3) return null;
  const c = e.callee;
  if (c.k !== "member" || c.computed || c.obj.k !== "ident" || c.obj.name !== "Object" || c.obj.global === true || c.prop.k !== "lit" || c.prop.text !== "defineProperty") return null;
  const desc = e.args[2]!;
  if (desc.k !== "object" || desc.props.length !== 4) return null;
  let value: Expr | null = null;
  const seen = new Set<string>();
  for (const p of desc.props) {
    if ("k" in p || p.computed || seen.has(p.key)) return null;
    seen.add(p.key);
    if (p.key === "value") value = p.value;
    else if (!["writable", "enumerable", "configurable"].includes(p.key) || p.value.k !== "lit" || p.value.text !== "true") return null;
  }
  return value;
}

/**
 * The ordered, observable effects of `stmts`: every `call`/`new` (by callee
 * shape + arity), every member write and every member **read**, `delete`,
 * `throw`, `return`, and an assignment to a non-`rN` name. A plain scratch
 * register's reassignment is never observable outside this list: the moment
 * a nested closure genuinely captures a value, that capture is itself an
 * assignment to a lexical environment slot (`_e<env>_<slot>`, never a raw
 * `rN` — see `IdentUses.nested`'s doc), which is a non-register name and so
 * already counts as an effect on its own; a register name can never *also*
 * be "the same binding a closure captured" (`identUses(...).nested` is
 * always `0` for one), so there is nothing further for this function to
 * detect through the register name itself. This is the whole guard an
 * expression-only stage-B rewrite gets: reorder or drop nothing here, and it
 * may do anything else it likes to how a value gets computed.
 */
export function effectSequence(stmts: readonly Stmt[]): readonly Effect[] {
  const out: Effect[] = [];
  const isVisible = (name: string): boolean => !isRegisterName(name);
  // F18: only a guarded effect (one sitting on top of an `optmember`/
  // `optcall` chain) carries `guardDepth` at all — omitted (not `0`) for
  // everything else, so every effect-sequence literal predating F18 (and
  // every fixture with no `?.` in it) is untouched byte-for-byte.
  const withDepth = <T extends { readonly k: "call" | "member-read" }>(effect: T, e: Expr): T => {
    const d = chainGuardDepth(e);
    return d > 0 ? { ...effect, guardDepth: d } : effect;
  };
  const visitExpr = (e: Expr): void => {
    switch (e.k) {
      case "call":
        // exprpre-1130 (spec 02 section 12): the emitter's own
        // `Reflect.apply`/`Reflect.construct` callee is not a read the
        // original program performs (it stands for a `Call`/`Construct`
        // instruction), so it is no effect to keep ordered against the
        // arguments. A program-level `Reflect` (`global: true`, or any other
        // callee) is still a real member read.
        if (!isEmitterReflectCallee(e.callee) && emitterDefineValue(e) === null) visitExpr(e.callee);
        e.args.forEach(visitExpr);
        out.push(withDepth({ k: "call", callee: calleeShape(e.callee), arity: e.args.length }, e));
        return;
      case "optcall": // F18: the args sit *inside* the guard — never evaluated when the callee is nullish.
        visitExpr(e.callee);
        e.args.forEach(visitExpr);
        out.push(withDepth({ k: "call", callee: calleeShape(e.callee), arity: e.args.length }, e));
        return;
      case "new":
        visitExpr(e.callee);
        e.args.forEach(visitExpr);
        out.push({ k: "new", callee: calleeShape(e.callee), arity: e.args.length });
        return;
      case "member":
        visitExpr(e.obj);
        if (e.computed) visitExpr(e.prop);
        out.push(withDepth({ k: "member-read" }, e));
        return;
      case "optmember": // F18
        visitExpr(e.obj);
        if (e.computed) visitExpr(e.prop);
        out.push(withDepth({ k: "member-read" }, e));
        return;
      case "class":
        // F24-1. Defining a class evaluates its `extends` expression, its
        // computed keys and its STATIC field initialisers, in that order, and
        // nothing else -- a method body is not run. The own-property
        // definitions the class performs are exactly the ones the
        // `class-recover` rung declares it deleted, so they are accounted for
        // by that rung's class-shape checker (spec 24 section 3.4), not here.
        // Instance field initialisers are NOT here: they run per construction
        // (`classDefinitionParts`).
        classDefinitionParts(e).forEach(visitExpr);
        return;
      case "await": // F25-1: a suspension is observable and never reorderable.
        visitExpr(e.arg);
        out.push({ k: "suspend", kind: "await" });
        return;
      case "yield": // F25-1
        if (e.arg !== null) visitExpr(e.arg);
        out.push({ k: "suspend", kind: e.delegate ? "yield*" : "yield" });
        return;
      case "unary":
        // `delete o.p` does not itself *read* `p` (unlike every other
        // appearance of a `member` node) — only `o` is evaluated.
        if (e.op === "delete " && e.arg.k === "member") {
          visitExpr(e.arg.obj);
          if (e.arg.computed) visitExpr(e.arg.prop);
          out.push({ k: "delete" });
        } else {
          visitExpr(e.arg);
          if (e.op === "delete ") out.push({ k: "delete" });
        }
        return;
      case "assign":
        if (e.target.k === "member") {
          visitExpr(e.target.obj);
          if (e.target.computed) visitExpr(e.target.prop);
          visitExpr(e.value);
          out.push({ k: "member-write" });
        } else if (e.target.k === "ident") {
          visitExpr(e.value);
          if (isVisible(e.target.name)) out.push({ k: "assign", name: e.target.name });
        } else {
          visitExpr(e.target);
          visitExpr(e.value);
        }
        return;
      case "bin":
      case "logical":
        visitExpr(e.left);
        visitExpr(e.right);
        return;
      case "cond":
        visitExpr(e.test);
        visitExpr(e.then);
        visitExpr(e.else);
        return;
      case "array":
        e.elements.forEach(visitExpr);
        return;
      case "object":
        e.props.forEach((p) => {
          if ("k" in p) {
            visitExpr(p.arg);
            out.push({ k: "call", callee: "<spread>", arity: 1 });
          } else {
            if (p.keyExpr !== undefined) visitExpr(p.keyExpr); // a computed key evaluates before its value
            visitExpr(p.value);
          }
        });
        return;
      case "spread":
        // F17: `...arg` iterates `arg` (Symbol.iterator/getters — real user
        // code), the same "calls-with-iteration" treatment §6 item 1's
        // canonical `expand` gives the underlying helper call it stands
        // for; a generic walker that dropped this would see a rewritten
        // spread site as a no-op.
        visitExpr(e.arg);
        out.push({ k: "call", callee: "<spread>", arity: 1 });
        return;
      case "seq":
        e.exprs.forEach(visitExpr);
        return;
      case "template":
        // F14 (docs/specs/passes/14-template-literal.md §3): a template is
        // its substitutions, in order — ToString on each is what the
        // `HermesInternal.concat` it replaced did too.
        e.exprs.forEach(visitExpr);
        return;
      case "tagged": {
        // F14: `tag`q0${e0}…`` is *the same call* the untagged lowering made
        // — `tag(templateObject, e0, …)` — so it records the same `(callee
        // shape, argc)` entry, `argc` counting the template object. Without
        // this line a rewritten site would look like a dropped call to every
        // later expression-only checker.
        visitExpr(e.tag);
        const subs = e.quasi.k === "template" ? e.quasi.exprs : [];
        subs.forEach(visitExpr);
        out.push({ k: "call", callee: calleeShape(e.tag), arity: subs.length + 1 });
        return;
      }
      case "jsx":
        // D20: a JSX element *is* its element-creation call — same effects,
        // same order, same `(callee shape, argc)` entry.
        visitExpr(jsxToCall(e));
        return;
      case "destructure": {
        // F16 §3: the `destructure` rung's own checker never uses this
        // generic path (it recomputes an exact `expand` and diffs that
        // through `effectSequence` instead — the real soundness proof); this
        // case exists so a *later* pass, diffing a range that still contains
        // a live destructure statement, does not see it as a no-op. Source,
        // then each pattern default's own effects in pattern order, then one
        // opaque effect for the destructuring itself (iterator protocol /
        // property reads / possible throws are real effects).
        visitExpr(e.source);
        walkPattern(e.pattern, visitExpr);
        out.push({ k: "call", callee: "<destructure>", arity: 0 });
        return;
      }
      default:
        return; // ident, lit, this, argumentsObject, func (its own frame)
    }
  };
  const visitStmts = (list: readonly Stmt[]): void => {
    for (const s of list) {
      switch (s.k) {
        case "expr":
          visitExpr(s.expr);
          break;
        case "init":
          visitExpr(s.value);
          if (isVisible(s.name)) out.push({ k: "assign", name: s.name });
          break;
        case "if":
          visitExpr(s.test);
          visitStmts(s.then);
          visitStmts(s.else);
          break;
        case "while":
          if (s.test !== undefined) visitExpr(s.test);
          visitStmts(s.body);
          break;
        case "do-while":
          visitExpr(s.test);
          visitStmts(s.body);
          break;
        case "for":
          if (s.init !== null) visitExpr(s.init);
          visitExpr(s.test);
          if (s.update !== null) visitExpr(s.update);
          visitStmts(s.body);
          break;
        case "for-in":
        case "for-of":
          visitExpr(s.right);
          if (s.left.k === "ident" && isVisible(s.left.name)) out.push({ k: "assign", name: s.left.name });
          visitStmts(s.body);
          break;
        case "labeled":
          visitStmts(s.body);
          break;
        case "return":
          if (s.arg !== null) visitExpr(s.arg);
          out.push({ k: "return" });
          break;
        case "throw":
          visitExpr(s.arg);
          out.push({ k: "throw" });
          break;
        case "try":
          visitStmts(s.block);
          visitStmts(s.handler);
          visitStmts(s.finalizer ?? []); // spec 30
          break;
        case "switch":
          visitExpr(s.disc);
          for (const c of s.cases) {
            if (c.test !== null) visitExpr(c.test);
            visitStmts(c.body);
          }
          break;
        case "iife":
          visitStmts(s.body);
          break;
        default:
          break; // decl, break, continue, func, directive, comment, raw
      }
    }
  };
  visitStmts(stmts);
  return out;
}

// `expressionOnlyCheck`'s read-before-def half only ever asks "is read
// position A before def position B" — any strictly order-preserving
// relabelling of statements answers that identically to real pre-order
// indices, so this private cache keys statements by a *persistent* float
// instead of `defUse`'s plain index: a statement kept by a rewrite (the
// reference-equal prefix/suffix below, the same split the effect-sequence
// half already computes) keeps the exact same key forever; only the
// handful of statements a splice actually replaces get a fresh key,
// interpolated strictly between their new neighbours. That turns
// "recompute def/use for the whole list every applied site" into
// "recompute it for the changed region, look up the unchanged region's
// positions from the last time they were computed" — `O(changed region)`
// amortised, not `O(list length)`, mirroring the effect-sequence half's own
// prefix/suffix trick one function down, extended with persistent state
// because (architecture sweep finding 1) unlike effects this check is a
// genuinely global property: whether a read is "before" a def depends on
// the *whole* list's order, not just the changed region's own order —
// hence "needs a global position; needs incremental state" in the QUEUE
// item this fixes. `defUse` itself (several other passes call it directly
// for real pre-order indices) is untouched; this cache is private to this
// one check.
// A single statement object can be visited by *more than one* independent
// numbering space: `stmtLists` yields every nested statement list as its
// own site (a function's top-level body *and* separately an `if`'s `then`
// body, say), and `defUse`'s positions are only meaningful relative to
// whichever `stmts` argument started that particular walk — a nested
// statement gets a different number as part of the enclosing list's walk
// than it gets when its own containing list is walked on its own. So the
// persistent key map must be scoped per numbering-space ("lineage"), not
// global by statement identity — a global `WeakMap<Stmt, number>` here
// would silently let an unrelated list's numbering clobber this one's the
// first time the two walks ever shared a statement object, which is
// exactly what `expression-only-check-differential.test.ts` caught before
// this fix landed. Each lineage's `posOf` is created once, at that
// lineage's first ("cold") call, and threaded forward by object identity
// through `keyedDefUseCache` exactly as `defUseCache`'s `Map<string,
// DefUse>` already is (`before` at generation *n*+1 is always literally the
// same array `after` was at generation *n* — `spliceList`'s `root===target`
// case returns `repl` unchanged — so a `WeakMap` keyed by list identity
// finds the previous generation's entry every time except the true start
// of a lineage).
// A name can be "read before its own first def" in `after` for a reason
// that has *nothing* to do with the current splice: register reuse (the
// same `rN` read for one purpose, then redefined later for an unrelated
// one) is a normal, harmless shape in lowered bytecode, but `defUse`'s
// "no read before the name's first def *in this list*" rule (deliberately
// conservative — it has no way to tell "harmless reuse" from "a rewrite
// broke evaluation order" apart) flags it anyway, every single time the
// *whole list* is scanned — which the original `defUse(after)` walk did on
// *every* call, so a name like this stays flagged for the entire lifetime
// of the list even though no rewrite ever touches either of its two
// occurrences. An incremental check must reproduce that "still flagged,
// forever, until something finally touches it" behaviour exactly, not just
// "is a name violating *because of this splice*" — `violating` below is
// that persistent set, carried forward by construction (a name's violation
// status among its own occurrences cannot change unless at least one of
// those occurrences sits in the touched region — proved in
// `incrementalReadBeforeDef`'s comment).
interface KeyedEntry {
  readonly du: Map<string, DefUse>;
  readonly posOf: WeakMap<Stmt, number>;
  readonly violating: ReadonlySet<string>;
}
const keyedDefUseCache = new WeakMap<readonly Stmt[], KeyedEntry>();
const KEY_GAP = 2 ** 20; // interpolation headroom; see the degenerate guard below

function isViolating({ defs, reads }: DefUse): boolean {
  if (defs.length === 0) return false; // read-only in this list: defined earlier, outside it
  const firstDef = Math.min(...defs);
  return reads.some((r) => r < firstDef);
}

function allViolations(du: Map<string, DefUse>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const [name, entry] of du) if (isViolating(entry)) out.add(name);
  return out;
}

function coldKeyedDefUse(list: readonly Stmt[]): KeyedEntry {
  const posOf = new WeakMap<Stmt, number>();
  let k = 0;
  const du = defUseWalk(list, (s) => {
    const key = k;
    k += KEY_GAP;
    posOf.set(s, key);
    return key;
  });
  const entry: KeyedEntry = { du, posOf, violating: allViolations(du) };
  keyedDefUseCache.set(list, entry);
  return entry;
}

/** Just the presence of each register name in `list` (no positions needed —
 *  callers only use the key set), for finding which names the *replaced*
 *  middle region (`before`'s side of the splice) used to touch. Bounded by
 *  the same "one pass site's own splice touches a small sub-range"
 *  assumption `expressionOnlyCheck` already relies on for the effect
 *  sequence, so this is `O(changed region)`, not `O(list length)`. */
function namesTouching(list: readonly Stmt[]): ReadonlySet<string> {
  return new Set(defUseWalk(list, () => 0).keys());
}

/** Incremental version of `for (const [name, {defs, reads}] of
 *  defUse(after)) …` — returns the first offending register name, or
 *  `null`. `head`/`tailBefore`/`tailAfter` are the reference-equal split
 *  points `expressionOnlyCheck` already found for the effect-sequence half. */
/** `dry` (the expr-rebuild prefilter, spec 02 section 9): judge a candidate
 *  `after` that will be DISCARDED without leaving any trace in the shared
 *  lineage. The mid-region walk re-keys statements `after` shares with
 *  `before` (an R1a fold's in-between statements), so a discarded `after`
 *  would otherwise corrupt `before`'s cached positions for every later
 *  check. Every key written is restored, and `after` is not cached. */
function incrementalReadBeforeDef(before: readonly Stmt[], after: readonly Stmt[], head: number, tailBefore: number, tailAfter: number, carry: boolean, dry = false, rewritten = false): string | null {
  if (!dry) return incrementalReadBeforeDefIn(before, after, head, tailBefore, tailAfter, carry, null, rewritten);
  const saved: Array<readonly [Stmt, number | undefined]> = [];
  dryWalkResult = null;
  try {
    return incrementalReadBeforeDefIn(before, after, head, tailBefore, tailAfter, carry, saved, rewritten);
  } finally {
    const { posOf } = keyedDefUseCache.get(before)!;
    const walked = dryWalkResult as DryWalk | null;
    if (walked !== null) {
      // Remember the keys the discarded walk assigned, so an accepting
      // non-dry call on the very same pair can replay them (`pendingDry`).
      const assigns: Array<readonly [Stmt, number]> = [];
      for (const [st] of saved) assigns.push([st, posOf.get(st)!]);
      dryWalkResult = { ...walked, saved, assigns };
    }
    for (let k = saved.length - 1; k >= 0; k--) {
      const [st, old] = saved[k]!;
      if (old === undefined) posOf.delete(st);
      else posOf.set(st, old);
    }
  }
}

/** What a dry incremental walk computed for `after`, captured so the
 *  expr-rebuild prefilter's accepted candidate need not be judged twice
 *  (perf2-1130): the stage-B driver runs `check` -- the same
 *  `expressionOnlyCheck`, non-dry -- on the very same `(before, after)`
 *  array pair straight after `match` returns it. Both trees are immutable
 *  and the verdict is a pure function of them; the only difference a
 *  non-dry call makes is the cache state it leaves behind, which is exactly
 *  `assigns` + `entry`, replayed by `commitPendingDry`. */
interface DryWalk {
  readonly beforeEntry: KeyedEntry;
  readonly entry: KeyedEntry;
  readonly saved: ReadonlyArray<readonly [Stmt, number | undefined]>;
  readonly assigns: ReadonlyArray<readonly [Stmt, number]>;
}
let dryWalkResult: DryWalk | null = null;
interface PendingDry extends DryWalk {
  readonly before: readonly Stmt[];
  readonly after: readonly Stmt[];
  readonly carry: boolean;
  readonly rewritten: boolean;
}
let pendingDry: PendingDry | null = null;

/** Replays an accepted dry walk as if the non-dry walk had just run, when
 *  the shared cache is provably still in the state the dry walk saw (same
 *  `before` entry, every key it touched back at its saved value). */
function commitPendingDry(p: PendingDry): boolean {
  if (keyedDefUseCache.get(p.before) !== p.beforeEntry || keyedDefUseCache.has(p.after)) return false;
  const { posOf } = p.beforeEntry;
  for (const [st, old] of p.saved) if (posOf.get(st) !== old) return false;
  for (const [st, key] of p.assigns) posOf.set(st, key);
  keyedDefUseCache.set(p.after, p.entry);
  return true;
}

function incrementalReadBeforeDefIn(before: readonly Stmt[], after: readonly Stmt[], head: number, tailBefore: number, tailAfter: number, carry: boolean, saved: Array<readonly [Stmt, number | undefined]> | null, rewritten: boolean): string | null {
  const { du: duBefore, posOf, violating: violatingBefore } = keyedDefUseCache.get(before) ?? coldKeyedDefUse(before);

  // `aKey` is deliberately `posOf(before[head])` — the *old* mid region's
  // own first statement, about to be discarded — not `posOf(before[head -
  // 1])` (the last unchanged statement itself). `defUseWalk`'s positions are
  // full pre-order, recursing into a statement's own nested bodies before
  // moving to its next sibling, so a top-level statement's *own* key is
  // smaller than everything in its own subtree; using it as the head/mid
  // boundary silently dropped every nested def/use inside the last
  // unchanged statement's own body into neither bucket (the differential
  // test caught this: a `labeled`/`if` block right before the splice point
  // lost its own `rN` reads). `before[head]` (old mid's first statement) is
  // guaranteed a bigger key than *all* of `before[head - 1]`'s subtree (the
  // walk only reaches it after finishing that whole subtree) and is
  // strictly less than everything from `before[tailBefore]` on, so it is
  // exactly the exclusive upper bound "head" needs — regardless of how
  // deeply nested `before[head - 1]` is. When `head === before.length`
  // there is no such statement (the splice is a pure append with nothing
  // after it in `before`); that one rare shape falls back to a full
  // recompute below rather than inventing a bound.
  const aKey = head < before.length ? posOf.get(before[head]!) : undefined;
  const bKey = tailAfter < after.length ? posOf.get(after[tailAfter]!) : undefined;
  // Every referenced statement is reference-shared with `before`, so its key
  // was assigned no later than `before` was itself cached (same lineage's
  // `posOf`). Defensive fallback (should be unreachable) if that invariant
  // is ever violated, and the honest fallback for the rare pure-append edge
  // case above.
  if ((head < before.length && aKey === undefined) || (tailAfter < after.length && bKey === undefined)) {
    if (saved === null) coldKeyedDefUse(after);
    return readBeforeDefBruteForceReference(before, after, carry, rewritten);
  }

  let prev = aKey;
  let degenerate = false;
  const afterMid = after.slice(head, tailAfter);
  const midDu = defUseWalk(afterMid, (s) => {
    const key = bKey === undefined ? (prev ?? -KEY_GAP) + KEY_GAP : prev === undefined ? bKey - KEY_GAP / 2 : (prev + bKey) / 2;
    if (key === prev || key === bKey) degenerate = true; // float precision exhausted (astronomically rare)
    prev = key;
    if (saved !== null) saved.push([s, posOf.get(s)]);
    posOf.set(s, key); // same lineage: append-only, never overwrites an existing statement's key
    return key;
  });
  if (degenerate) {
    // Thousands of splices landing in the exact same gap: drop the cached
    // lineage and pay one full recompute, same as a cold call for a fresh
    // list — always sound, just not `O(changed region)` this one time.
    if (saved === null) coldKeyedDefUse(after);
    return readBeforeDefBruteForceReference(before, after, carry, rewritten);
  }

  const touched = new Set<string>(midDu.keys());
  for (const name of namesTouching(before.slice(head, tailBefore))) touched.add(name);

  const merged = new Map<string, DefUse>(duBefore); // shallow: O(distinct names), not O(list length)
  for (const name of touched) {
    const bef = duBefore.get(name);
    const mid = midDu.get(name);
    const headDefs = aKey === undefined || bef === undefined ? [] : bef.defs.filter((k) => k < aKey);
    const headReads = aKey === undefined || bef === undefined ? [] : bef.reads.filter((k) => k < aKey);
    const tailDefs = bKey === undefined || bef === undefined ? [] : bef.defs.filter((k) => k >= bKey);
    const tailReads = bKey === undefined || bef === undefined ? [] : bef.reads.filter((k) => k >= bKey);
    const defs = [...headDefs, ...(mid?.defs ?? []), ...tailDefs];
    const reads = [...headReads, ...(mid?.reads ?? []), ...tailReads];
    if (defs.length === 0 && reads.length === 0) merged.delete(name);
    else merged.set(name, { defs, reads });
  }

  // `violating(after) = (violating(before) \ touched) ∪ {touched names that
  // are themselves violating in `merged`}` — a name's violation status
  // among its own occurrences only depends on the relative order of those
  // occurrences; an untouched name's occurrences are every one either in
  // `head` (unchanged, same order as `before`) or in `tail` (unchanged
  // *and* shifted together, so their order relative to each other and to
  // `head` is preserved), so its status cannot change. A touched name's
  // status is recomputed fresh above regardless of what it used to be.
  const violating = new Set<string>();
  for (const name of violatingBefore) if (!touched.has(name)) violating.add(name);
  for (const name of touched) {
    const entry = merged.get(name);
    if (entry !== undefined && isViolating(entry)) violating.add(name);
  }
  if (saved === null) keyedDefUseCache.set(after, { du: merged, posOf, violating }); // same lineage: `posOf` is carried forward, not copied
  else dryWalkResult = { beforeEntry: keyedDefUseCache.get(before)!, entry: { du: merged, posOf, violating }, saved: [], assigns: [] };
  // Only a violation the rewrite introduced refuses (docs/specs/passes/
  // 04-call-shape.md section 10, >3-argument `f.call`): a name already read
  // before its first def in `before` (a register live into this list, then
  // reassigned in it) is carried when its first def is the same statement,
  // outside the changed region. Then every read before that def is either in
  // the unchanged prefix, or (first def in the suffix) reads the live-in
  // value both before and after, with no def of the name in between.
  if (!carry) {
    for (const name of violating) return name;
    return null;
  }
  const outside = (k: number): boolean => (aKey !== undefined && k < aKey) || (bKey !== undefined && k >= bKey);
  for (const name of violating) {
    if (!touched.has(name)) {
      if (violatingBefore.has(name)) continue;
      return name;
    }
    const bef = duBefore.get(name);
    const aft = merged.get(name);
    if (violatingBefore.has(name) && bef !== undefined && aft !== undefined) {
      const fb = Math.min(...bef.defs);
      if (fb === Math.min(...aft.defs) && outside(fb)) continue;
      // Prefix-only live-in (ladder-1130): the rewrite deleted the first
      // def (a dead store), so `after`'s first def is an unchanged suffix
      // statement, and every read that precedes the first def, in `before`
      // and in `after`, lies in the unchanged prefix. The live-in value is
      // then read by exactly the same statements in both. A first def that
      // is itself rewritten stays refused (rt-fcall4).
      const fa = Math.min(...aft.defs);
      if (aKey !== undefined && bKey !== undefined && fa >= bKey && bef.reads.every((k) => k >= fb || k < aKey) && aft.reads.every((k) => k >= fa || k < aKey)) continue;
      // Rewritten first def (`carryRewrittenFirstDef`, exprpre-1130, spec 02
      // section 12): the same argument with the first def in the changed
      // middle, in both `before` and `after`. Every read ahead of it is an
      // unchanged prefix read (no def precedes it in either list), so it
      // sees the live-in value both times; a read the rewrite placed ahead
      // of the new first def outside the prefix still refuses. Opt-in: the
      // def's new VALUE is the caller's own checker's proof to make.
      if (rewritten && aKey !== undefined && fb >= aKey && fa >= aKey && bef.reads.every((k) => k >= fb || k < aKey) && aft.reads.every((k) => k >= fa || k < aKey)) continue;
    }
    return name;
  }
  return null;
}

/** From scratch: the first name `after` reads before its first def that is
 *  not carried over from `before` (the same rule `incrementalReadBeforeDef`
 *  returns by: violating in `before` too, its first def the same statement
 *  object, in the unchanged prefix or suffix). */
function readBeforeDefBruteForceReference(before: readonly Stmt[], after: readonly Stmt[], carry = true, rewritten = false): string | null {
  let head = 0;
  const minLen = Math.min(before.length, after.length);
  while (head < minLen && before[head] === after[head]) head++;
  let tb = before.length;
  let ta = after.length;
  while (tb > head && ta > head && before[tb - 1] === after[ta - 1]) {
    tb--;
    ta--;
  }
  // `defUse` positions count every statement walked (nested ones too), so the
  // prefix/suffix boundaries are taken as walk positions of the boundary
  // statements, not top-level indices.
  const walk = (list: readonly Stmt[]): { du: Map<string, DefUse>; pos: Map<Stmt, number>; end: number } => {
    let n = 0;
    const pos = new Map<Stmt, number>();
    const du = defUseWalk(list, (st) => {
      pos.set(st, n);
      return n++;
    });
    return { du, pos, end: n };
  };
  const B = walk(before);
  const A = walk(after);
  const at = (w: typeof B, list: readonly Stmt[], i: number): number => (i < list.length ? (w.pos.get(list[i]!) ?? w.end) : w.end);
  const headB = at(B, before, head);
  const tailB = at(B, before, tb);
  const tailA = at(A, after, ta);
  for (const [name, { defs, reads }] of A.du) {
    if (defs.length === 0) continue;
    const firstDef = Math.min(...defs);
    if (!reads.some((r) => r < firstDef)) continue;
    const b = B.du.get(name);
    if (carry && b !== undefined && b.defs.length > 0) {
      const fb = Math.min(...b.defs);
      const carried = b.reads.some((r) => r < fb) && ((fb < headB && firstDef === fb) || (fb >= tailB && firstDef - tailA === fb - tailB));
      if (carried) continue;
      // Prefix-only live-in (mirrors `incrementalReadBeforeDef`): head
      // positions are identical in both walks (same prefix objects).
      const prefixOnly = head < before.length && ta < after.length && firstDef >= tailA && b.reads.some((r) => r < fb) && b.reads.every((r) => r >= fb || r < headB) && reads.every((r) => r >= firstDef || r < headB);
      if (prefixOnly) continue;
      // Rewritten first def (mirrors `incrementalReadBeforeDef`).
      const rewrittenFirst = rewritten && fb >= headB && firstDef >= headB && b.reads.some((r) => r < fb) && b.reads.every((r) => r >= fb || r < headB) && reads.every((r) => r >= firstDef || r < headB);
      if (rewrittenFirst) continue;
    }
    return name;
  }
  return null;
}

/** Test-only hook: when set, `expressionOnlyCheck` also runs
 *  `readBeforeDefBruteForceReference` on every call and reports both
 *  verdicts here. `null` (the default) costs one pointer check per call and
 *  changes no behaviour. */
export let _expressionOnlyCheckDiffProbe: ((before: readonly Stmt[], after: readonly Stmt[], oldVerdict: string | null, newVerdict: string | null) => void) | null = null;

export function _setExpressionOnlyCheckDiffProbeForTests(probe: typeof _expressionOnlyCheckDiffProbe): void {
  _expressionOnlyCheckDiffProbe = probe;
}

/** §4.3's expression-only `check`: the effect sequence is unchanged, and no
 *  `rN` in `after` is read before its own first def in `after` (a rewrite
 *  must not read a register earlier than the point it is actually computed). */
export interface ExpressionOnlyOptions {
  /** Carry a read-before-def the rewrite did not introduce (default). `false`
   *  is the strict form, which refuses every fold in a list with any such
   *  register: expr-rebuild asks for it in a derived-constructor frame,
   *  whose unfolded lowering super-call, inline-new and private-fields
   *  match (docs/specs/passes/02-expr-rebuild.md, "Carried live-in reads"). */
  readonly carryLiveIn?: boolean;
  /** The candidate `after` will be discarded: leave the shared incremental
   *  def-use cache exactly as it was (spec 02 section 9's prefilter). */
  readonly dryRun?: boolean;
  /** Also carry a live-in register whose first def is itself inside the
   *  changed region of both lists, when every read ahead of it (before and
   *  after) is in the unchanged prefix. Only for a rung whose own checker
   *  independently proves the rewritten def computes the same value
   *  (expr-rebuild's `classifySite` + exact-shape re-derivation): this
   *  check alone cannot tell `r3 = 1` from `r3 = 5` (rt-fcall4). */
  readonly carryRewrittenFirstDef?: boolean;
}

export function expressionOnlyCheck(before: readonly Stmt[], after: readonly Stmt[], opts: ExpressionOnlyOptions = {}): CheckResult {
  const carry = opts.carryLiveIn ?? true;
  const rewritten = carry && opts.carryRewrittenFirstDef === true;
  const dry = opts.dryRun === true;
  const pending = pendingDry;
  pendingDry = null;
  if (!dry && pending !== null && _expressionOnlyCheckDiffProbe === null && pending.before === before && pending.after === after && pending.carry === carry && pending.rewritten === rewritten && commitPendingDry(pending)) return { ok: true };
  // `effectSequence` is concatenative (`visitStmts` is a plain left-to-right
  // walk with no state carried between statements), so
  // `effectSequence(before) === effects(before[0,h)) ++ effects(before[h,tb))
  // ++ effects(before[tb,end))`, and identically for `after` with the same
  // split points. A rewrite from this framework only ever touches a small
  // sub-range of `before` (one pass site's own splice) and leaves every
  // other statement the exact same object, so stripping the reference-equal
  // (by construction, unchanged) prefix and suffix first and comparing only
  // the differing middle is the exact same result as comparing the whole
  // list — never a looser check — for `O(changed region)` instead of
  // `O(list.length)` per check. A large bundle's module-root function can be
  // thousands of statements long with a check running per applied site;
  // before this the whole list's effect sequence (and its `JSON.stringify`)
  // was rebuilt from scratch every time (`docs/BUGS.md`'s superlinear-pass
  // row).
  let head = 0;
  const minLen = Math.min(before.length, after.length);
  while (head < minLen && before[head] === after[head]) head++;
  let tailBefore = before.length;
  let tailAfter = after.length;
  while (tailBefore > head && tailAfter > head && before[tailBefore - 1] === after[tailAfter - 1]) {
    tailBefore--;
    tailAfter--;
  }
  const eb = JSON.stringify(effectSequence(before.slice(head, tailBefore)));
  const ea = JSON.stringify(effectSequence(after.slice(head, tailAfter)));
  if (eb !== ea) return { ok: false, reason: "the rewrite changed the observable effect sequence" };
  if (dry) dryWalkResult = null;
  const violation = incrementalReadBeforeDef(before, after, head, tailBefore, tailAfter, carry, dry, rewritten);
  if (_expressionOnlyCheckDiffProbe !== null) _expressionOnlyCheckDiffProbe(before, after, readBeforeDefBruteForceReference(before, after, carry, rewritten), violation);
  if (violation !== null) return { ok: false, reason: `${violation} is read before its first def in the rewrite` };
  const walked = dryWalkResult as DryWalk | null;
  if (dry && walked !== null && _expressionOnlyCheckDiffProbe === null) pendingDry = { ...walked, before, after, carry, rewritten };
  dryWalkResult = null;
  return { ok: true };
}

// ---------------------------------------------------------------------------
// F1 — the stage-B driver.
// ---------------------------------------------------------------------------

export interface AstApplyResult {
  readonly body: readonly Stmt[];
  readonly applied: readonly AppliedRecord[];
  readonly abandoned: readonly AbandonedRecord[];
  readonly diagnostics: readonly Diagnostic[];
}

/** Mirrors `driver.ts`'s `MAX_SITES_PER_PASS`: the real backstop behind "a
 *  refused site is never retried" for a matcher that keeps matching. */
const MAX_SITES_PER_PASS = 10_000;

/** The per-function work budget of `applyAstPasses`, in statement visits:
 *  every site round (one `firstAstMatch` scan + rewrite + check) is charged
 *  the function's statement count. The drivers rescan from the top after
 *  every accepted site and most rungs' `match`/`check` are linear in the
 *  list, so a long straight-line body is cubic overall -- corpus a05's
 *  icon-registry factory (7,070 `Object.defineProperty` getters, ~42k
 *  statements) ran for hours. Deterministic (no clock): past the budget the
 *  pass in flight is reverted, the remaining passes are skipped for that
 *  function only, and `W_PASS_BUDGET` says so; the function keeps its
 *  verified pre-pass body, so the output stays correct, only less readable.
 *  `HBC2JS_AST_PASS_WORK` overrides it (tests). */
export const AST_PASS_WORK_DEFAULT = 400_000_000;
function astPassWorkBudget(): number {
  const env = process.env.HBC2JS_AST_PASS_WORK;
  const n = env === undefined || env === "" ? NaN : Number(env);
  return Number.isFinite(n) && n > 0 ? n : AST_PASS_WORK_DEFAULT;
}
/** Statements in `body`, nested lists included (the unit `applyAstPasses`
 *  charges per site round). */
function stmtCount(body: readonly Stmt[]): number {
  let n = 0;
  for (const list of stmtLists(body, { sameFrame: false })) n += list.length;
  return n;
}

type StmtListPass = Pass<readonly Stmt[]>;

/**
 * One pass at a time, innermost statement list first, until the pass stops
 * matching. Per site, only the rung's own `check` guards it (the stage-A
 * per-site round-trip is too expensive at this granularity); once per
 * (pass, function), after that pass's sites are exhausted, `parses` is the
 * whole-function guard — on failure this pass's work on this function is
 * reverted (not just abandoned site-by-site) and one `W_PASS_ABANDONED`
 * fires with reason `"whole-function parse failed"`.
 */
/** A body transform `applyAstPasses` runs once, immediately before the pass
 *  named `before` (or after the last pass when none has that name). The
 *  overlay's live-range names use it to fill `reg-split`'s webs right before
 *  `var-naming` (docs/RENAME.md); it must be a pure alpha-rename. */
export interface AstInterpose {
  readonly before: string;
  readonly apply: (body: readonly Stmt[]) => readonly Stmt[];
}

export function applyAstPasses(fnBody: readonly Stmt[], passes: readonly StmtListPass[], base: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody">, interpose?: AstInterpose): AstApplyResult {
  // The liveness module's frame root (strict-mode check only; restored on
  // every exit, including a re-entrant call or a crash).
  const prevFrame = setLivenessFrame(null);
  try {
    return applyAstPassesIn(fnBody, passes, base, interpose);
  } finally {
    setLivenessFrame(prevFrame);
  }
}

function applyAstPassesIn(fnBody: readonly Stmt[], passes: readonly StmtListPass[], base: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody">, interpose?: AstInterpose): AstApplyResult {
  const applied: AppliedRecord[] = [];
  const abandoned: AbandonedRecord[] = [];
  const diagnostics: Diagnostic[] = [];
  const appliedNames: string[] = [];
  let current = fnBody;

  let interposed = interpose === undefined;
  const budget = astPassWorkBudget();
  let work = 0;
  let overBudget = false;
  for (const pass of passes) {
    if (overBudget) break;
    if (!interposed && pass.name === interpose!.before) {
      current = interpose!.apply(current);
      interposed = true;
    }
    const passStart = passTimingNow();
    const beforePass = current;
    const appliedCountBefore = applied.length;
    const refused = new Set<readonly Stmt[]>();
    // W_PASS_REFUSED (mirrors driver.ts): distinct (reason -> site
    // identities) this pass has reported refusing for the current function.
    const refusals = new Map<string, Set<unknown>>();
    const refuse = (node: unknown, reason: string): void => {
      let sites = refusals.get(reason);
      if (sites === undefined) refusals.set(reason, (sites = new Set()));
      sites.add(node);
    };
    let firedHere = false;
    const size = stmtCount(current);
    for (let guard = 0; guard < MAX_SITES_PER_PASS; guard++) {
      work += size;
      if (work > budget) {
        overBudget = true;
        break;
      }
      setLivenessFrame(current);
      const ctx: PassContext = { ...base, applied: appliedNames, fnBody: current, refuse };
      const site = firstAstMatch(current, pass, ctx, refused);
      if (site === null) break;
      const { list, match } = site;
      let after: readonly Stmt[];
      let verdict: CheckResult;
      try {
        after = pass.rewrite(match, ctx);
        verdict = pass.check(list, after, ctx);
      } catch (e) {
        throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw at fn#${match.at.functionIndex} @${match.at.offset}: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: match.at.functionIndex, section: "passes" });
      }
      if (!verdict.ok) {
        refused.add(list);
        abandoned.push({ pass: pass.name, at: match.at, reason: verdict.reason ?? "check failed" });
        continue;
      }
      current = spliceList(current, list, after);
      applied.push({ pass: pass.name, at: match.at });
      firedHere = true;
    }
    setLivenessFrame(null);
    for (const [reason, sites] of refusals) {
      diagnostics.push({ severity: "info", code: "W_PASS_REFUSED", message: `pass ${pass.name} refused ${sites.size} site(s): ${reason}`, context: { pass: pass.name, reason, count: sites.size } });
    }
    if (overBudget) {
      applied.length = appliedCountBefore;
      current = beforePass;
      diagnostics.push({
        severity: "warn",
        code: "W_PASS_BUDGET",
        message: `fn#${base.functionIndex}: AST passes stopped at "${pass.name}" after ${work} statement visits (budget ${budget}, ${size} statements); the function keeps its unrewritten body from there on`,
        context: { functionIndex: base.functionIndex, pass: pass.name, count: size },
      });
      break;
    }
    if (!firedHere) {
      recordPassTime(pass.name, passStart);
      continue;
    }
    const ok = parses(current);
    recordPassTime(pass.name, passStart);
    if (ok) {
      appliedNames.push(pass.name);
      continue;
    }
    // Whole-function guard failed: revert every site this pass accepted on
    // this function, and record one abandonment in their place.
    const lastOffset = applied[applied.length - 1]?.at.offset ?? 0;
    applied.length = appliedCountBefore;
    current = beforePass;
    abandoned.push({ pass: pass.name, at: { functionIndex: base.functionIndex, offset: lastOffset }, reason: "whole-function parse failed" });
  }
  for (const a of abandoned) {
    diagnostics.push({ severity: "info", code: "W_PASS_ABANDONED", message: `pass ${a.pass} left fn#${a.at.functionIndex} @${a.at.offset} as is: ${a.reason}`, context: { functionIndex: a.at.functionIndex, offset: a.at.offset } });
  }
  if (!interposed) current = interpose!.apply(current);
  return { body: current, applied, abandoned, diagnostics };
}

function firstAstMatch(fnBody: readonly Stmt[], pass: StmtListPass, ctx: PassContext, refused: ReadonlySet<readonly Stmt[]>): { list: readonly Stmt[]; match: NonNullable<ReturnType<StmtListPass["match"]>> } | null {
  for (const list of stmtLists(fnBody, { sameFrame: pass.sameFrame === true })) {
    if (refused.has(list)) continue;
    let m: ReturnType<StmtListPass["match"]>;
    try {
      m = pass.match(list, ctx);
    } catch (e) {
      throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw in match: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: ctx.functionIndex, section: "passes" });
    }
    if (m !== null) return { list, match: m };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Bytecode provenance for a stage-B statement (spec
// `docs/specs/passes/20-object-literal.md` §4). Two Hermes opcodes with
// different semantics can lower to the *same* JS AST node — `PutNewOwnById`
// (an own-property define) and `PutById` (a full [[Set]] that walks the
// prototype chain) both print as `o.k = v` — so a rung that may only fire on
// one of them has to ask which instruction the statement came from. That
// answer lives in the emitter's `Origin` stamp plus the function's CFG, both
// of which are framework, not pass, territory (D12a).
import type { FunctionCfg } from "../cfg/types.ts";
import { originOf as emitOriginOf } from "../emit/origin.ts";
export type { Origin } from "../emit/ast.ts";
export type { ObjectProp, SpreadProp } from "../emit/ast.ts";

/** The bytecode origin recorded on a statement by the emitter, if any.
 *  Absent for a statement no single instruction produced (spec 05 §16). */
export const originOf = emitOriginOf;

const OPCODE_INDEX = new WeakMap<FunctionCfg, ReadonlyMap<number, string>>();

/** Opcode name of the instruction at function-relative byte `offset`, or
 *  `null` when no instruction starts there. Memoised per `FunctionCfg`: the
 *  index is built once and reused by every site of every rung. */
export function opcodeAt(cfg: FunctionCfg, offset: number): string | null {
  let index = OPCODE_INDEX.get(cfg);
  if (index === undefined) {
    const m = new Map<number, string>();
    for (const b of cfg.blocks) for (const insn of b.instructions) m.set(insn.offset, insn.name);
    index = m;
    OPCODE_INDEX.set(cfg, index);
  }
  return index.get(offset) ?? null;
}

/**
 * F24-2 (docs/specs/passes/24-class-recover.md section 2): class-creation
 * *provenance*, read straight off the instruction the emitter stamped on the
 * statement. Shape alone cannot tell a real class from an ES5-transpiled one
 * (spec 24 sections 1.5 and 1.8) -- both are `Object.defineProperty` on a
 * `.prototype` -- so the `class-recover` rung keys on this and nothing else.
 * `null` when no `CreateBaseClass`/`CreateDerivedClass` starts at `offset`.
 */
export interface ClassSite {
  readonly derived: boolean;
  /** Operand 0: the register the constructor value lands in. */
  readonly ctorReg: number;
  /** Operand 1: the register the prototype object lands in. Equal to
   *  `ctorReg` when hermesc aliased them (spec 24 section 1.4 / F24-3). */
  readonly protoReg: number;
  /** Derived form only: the register holding the superclass value. */
  readonly superReg: number | null;
  /** The function-table index of the constructor. */
  readonly ctorFnIdx: number;
  readonly offset: number;
}

const CLASS_SITE_INDEX = new WeakMap<FunctionCfg, ReadonlyMap<number, ClassSite>>();

export function classSiteAt(cfg: FunctionCfg, offset: number): ClassSite | null {
  let index = CLASS_SITE_INDEX.get(cfg);
  if (index === undefined) {
    const m = new Map<number, ClassSite>();
    for (const b of cfg.blocks) {
      for (const insn of b.instructions) {
        const derived = insn.name === "CreateDerivedClass" || insn.name === "CreateDerivedClassLongIndex";
        const base = insn.name === "CreateBaseClass" || insn.name === "CreateBaseClassLongIndex";
        if (!derived && !base) continue;
        // Operand layout (src/emit/lower.ts): base is
        // `dst_ctor, dst_prototype, env, fnIdx`; derived inserts the
        // superclass register before the function index.
        const ops = insn.operands.map((o) => o.value as number);
        m.set(insn.offset, {
          derived,
          ctorReg: ops[0]!,
          protoReg: ops[1]!,
          superReg: derived ? ops[3]! : null,
          ctorFnIdx: derived ? ops[4]! : ops[3]!,
          offset: insn.offset,
        });
      }
    }
    index = m;
    CLASS_SITE_INDEX.set(cfg, index);
  }
  return index.get(offset) ?? null;
}

/** Stores to `reg` whose value can never be read: a store whose value is a
 *  call and whose very next statement in the SAME list is an unconditional
 *  `throw`. Hermes emits exactly one of these per constructor that
 *  brand-checks itself -- `r1 = __hbc_b_throwTypeError("Cannot initialize
 *  private field twice."); throw new Error("hbc2js: unreachable");` -- and the
 *  store is pure noise there: the helper never returns. Counting them lets a
 *  rung that substitutes `this` for `reg` keep its writes guard exact and
 *  demote each dead store to a bare expression statement, which is what keeps
 *  the substituted body legal JS (`this = f` is not). Shared by `ctor-this`
 *  (R-CT3) and `super-call` (R-SC4), which meet the same Hermes-emitted shape
 *  in a base and in a derived constructor respectively.
 */
export function deadCallStores(body: readonly Stmt[], reg: string): number {
  let n = 0;
  for (const list of stmtLists(body)) {
    for (let i = 0; i < list.length; i++) {
      const st = list[i]!;
      const value = st.k === "init" && st.name === reg ? st.value : st.k === "expr" && st.expr.k === "assign" && st.expr.target.k === "ident" && st.expr.target.name === reg ? st.expr.value : null;
      if (value === null || value.k !== "call") continue;
      if (list[i + 1]?.k === "throw") n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Dead register stores (shared by globalthis-dead-store R11 and
// hermes-internal-dead-store R18).
// ---------------------------------------------------------------------------

export interface DeadStoreAnalysis {
  /** Every statement this rung deletes, by identity. Empty means "no site". */
  readonly deadStores: ReadonlySet<Stmt>;
  /** `deadStores`, plus the register name each one wrote — for `check`. */
  readonly deadRegisters: ReadonlyMap<Stmt, string>;
}

/**
 * "Is `reg`'s value, as stored by the candidate at `list[fromIndex - 1]`,
 * ever read before something redefines it?" — a purely local, position-
 * sensitive scan of `list[fromIndex..]`, the same shape of question
 * `expr-rebuild`'s own R1b deadness rule asks (`isDeadAfter`/D-a there),
 * needed here for exactly the reason expr-rebuild's own check cannot
 * answer it for us: this rung looks at the function *after*
 * `global-access` has already folded the guarded read away, so a
 * whole-function "is `reg` read anywhere at all" count (D-b's shortcut)
 * can be fooled by a read that belongs to a *later*, unrelated write of
 * the same register (Hermes reuses a dead register for the next unrelated
 * value — the same reuse `global-access`'s own `isProvenGlobal` and
 * `reg-split`'s webs both already model) rather than to this one.
 *
 * - A read of `reg` anywhere in a scanned statement (`identUses([s], reg)
 *   .reads > 0`, which already recurses into that statement's own nested
 *   lists): "not-dead" — the store's value really does reach a read.
 * - A write with no accompanying read: "dead" when it is exactly the plain
 *   top-level shape `reg = …` / `let reg = …` (an unconditional
 *   redefinition — nothing between the candidate and here read the old
 *   value, so it never will), else "unknown" — a write buried in a
 *   branch/loop does not *prove* every path redefines `reg`, and this
 *   scan has no reachability analysis to settle it (§4 condition 6 of
 *   `global-access` names the same limit for the same reason).
 * - No mention of `reg` at all in a scanned statement: transparent, keep
 *   scanning.
 * - Reaching the end of `list`: "dead" when `list` is the function's own
 *   top-level body (`isFnBody`) — there is nothing left to reach.
 *   Otherwise "unknown": whatever follows the enclosing block might still
 *   read the old value, and this scan does not look past `list`'s own end.
 */
/** Can control leave the list that holds `s` through `s` by a `break` or
 *  `continue` whose target is not inside `s` itself? (`return`/`throw` are
 *  the caller's business; a `raw` statement is opaque, so it counts.) */
function leavesList(s: Stmt): boolean {
  const labels: string[] = [];
  const list = (l: readonly Stmt[], loops: number, switches: number): boolean => l.some((t) => one(t, loops, switches));
  const one = (t: Stmt, loops: number, switches: number): boolean => {
    switch (t.k) {
      case "break":
        return t.label === null ? loops + switches === 0 : !labels.includes(t.label);
      case "continue":
        return t.label === null ? loops === 0 : !labels.includes(t.label);
      case "raw":
        return true;
      case "if":
        return list(t.then, loops, switches) || list(t.else, loops, switches);
      case "labeled": {
        labels.push(t.label);
        const r = list(t.body, loops, switches);
        labels.pop();
        return r;
      }
      case "while":
      case "do-while":
      case "for":
      case "for-in":
      case "for-of": {
        if (t.label !== null) labels.push(t.label);
        const r = list(t.body, loops + 1, switches);
        if (t.label !== null) labels.pop();
        return r;
      }
      case "switch":
        return t.cases.some((c) => list(c.body, loops, switches + 1));
      case "try":
        return list(t.block, loops, switches) || list(t.handler, loops, switches) || list(t.finalizer ?? [], loops, switches);
      default:
        return false;
    }
  };
  return one(s, 0, 0);
}

type LocalVerdict = "dead" | "not-dead" | "unknown";

function isDeadLocally(list: readonly Stmt[], fromIndex: number, reg: string, isFnBody: boolean, exitIsDead = false): LocalVerdict {
  for (let m = fromIndex; m < list.length; m++) {
    const s = list[m]!;
    const u = identUses([s], reg);
    if (u.reads > 0) return "not-dead";
    // A statement that can jump out of `list` (a `break`/`continue` whose
    // target encloses `list`) is a path that skips everything after it, so a
    // later plain write no longer proves the store dead (torture s4
    // parseHarborMeadow_mn: `break L0` past the register's reuse).
    if (leavesList(s)) return "unknown";
    if (u.writes > 0) {
      const isPlainWrite = (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg) || (s.k === "init" && s.name === reg);
      return isPlainWrite ? "dead" : "unknown";
    }
    // `exitIsDead` (the caller has proved the function has no `try`, so no
    // `finally`/`catch` can observe the register after this): a `return` or
    // `throw` that does not read `reg` leaves the frame for good.
    if (exitIsDead && (s.k === "return" || s.k === "throw")) return "dead";
  }
  return isFnBody ? "dead" : "unknown";
}

/** Which statement shape a dead-store rung may delete: `list[k]` is a store
 *  of an effect-free value into register `reg`, or null. Positional so a
 *  recogniser can prove a register's value from the statement before it. */
export type StoreRecogniser = (list: readonly Stmt[], k: number) => { readonly reg: string } | null;

/** `analyze`'s scan with the store shape as a parameter — shared with
 *  `hermes-internal-dead-store` (R18), whose stores are equally effect-free. */
export function analyzeWith(fnBody: readonly Stmt[], recognise: StoreRecogniser, opts: { readonly exitIsDead?: boolean } = {}): DeadStoreAnalysis {
  const deadStores = new Set<Stmt>();
  const deadRegisters = new Map<Stmt, string>();
  // `sameFrame`: the resume closure's lists too (Pass.sameFrame). A list in
  // there is never `fnBody`, so reaching its end is "unknown" (a later
  // resume may read the register) and only the whole-function read count,
  // which already sees through the closure, can call the store dead. For the
  // same reason `exitIsDead` never applies inside one: a `return` there ends
  // one resume, not the frame.
  const lists = stmtLists(fnBody, { sameFrame: true });
  const ownLists = new Set(stmtLists(fnBody));
  const exitIsDead = opts.exitIsDead === true && !lists.some((l) => l.some((s) => s.k === "try"));
  for (const list of lists) {
    const isFnBody = list === fnBody;
    for (let k = 0; k < list.length; k++) {
      const s = list[k]!;
      const store = recognise(list, k);
      if (store === null) continue;
      // liveaudit-1130: inside a `try` block the plain overwrite that
      // `isDeadLocally` takes as a kill may never run (anything between may
      // throw), and the handler/finalizer then reads the old value.
      const local = exceptionLiveRegisters(fnBody, list).has(store.reg) ? "unknown" : isDeadLocally(list, k + 1, store.reg, isFnBody, exitIsDead && ownLists.has(list));
      const dead = local === "dead" || (local === "unknown" && identUses(fnBody, store.reg).reads === 0);
      if (!dead) continue;
      deadStores.add(s);
      deadRegisters.set(s, store.reg);
    }
  }
  return { deadStores, deadRegisters };
}

/** Delete every statement `analyze` named, leaving everything else (order,
 *  identity, every other field) untouched. */
export function applyAnalysis(fnBody: readonly Stmt[], a: DeadStoreAnalysis): readonly Stmt[] {
  let current = fnBody;
  for (const list of stmtLists(fnBody, { sameFrame: true })) {
    const keep = list.filter((s) => !a.deadStores.has(s));
    if (keep.length !== list.length) current = spliceList(current, list, keep);
  }
  return current;
}

// Moved from var-naming/frame.ts (shared with closure-naming).
export interface FrameVisitor {
  readonly stmt?: (s: Stmt) => void;
  readonly expr?: (e: Expr) => void;
}

/** Pre-order traversal of every statement/expression reachable from `stmts`,
 *  stopping at any nested `func` (statement or expression) without
 *  recursing into its body — a register found there is a different frame's
 *  own local that happens to share a number, never this frame's binding. */
export function walkFrame(stmts: readonly Stmt[], visit: FrameVisitor): void {
  const walkExpr = (e: Expr): void => {
    visit.expr?.(e);
    switch (e.k) {
      case "member":
        walkExpr(e.obj);
        if (e.computed) walkExpr(e.prop);
        return;
      case "call":
      case "new":
        walkExpr(e.callee);
        e.args.forEach(walkExpr);
        return;
      case "bin":
      case "logical":
        walkExpr(e.left);
        walkExpr(e.right);
        return;
      case "unary":
        walkExpr(e.arg);
        return;
      case "assign":
        walkExpr(e.target);
        walkExpr(e.value);
        return;
      case "cond":
        walkExpr(e.test);
        walkExpr(e.then);
        walkExpr(e.else);
        return;
      case "array":
        e.elements.forEach(walkExpr);
        return;
      case "object":
        e.props.forEach((p) => propParts(p).forEach((q) => walkExpr(q)));
        return;
      case "class": // F24-1: superclass + computed keys run in this frame; member bodies do not
        if (e.superClass !== null) walkExpr(e.superClass);
        for (const m of e.members) if (m.computed) walkExpr(m.key);
        return;
      case "optmember": // F18 (bench 2026-11-24: an `r?.x` read was invisible here)
        walkExpr(e.obj);
        if (e.computed) walkExpr(e.prop);
        return;
      case "optcall": // F18
        walkExpr(e.callee);
        for (const a of e.args) walkExpr(a);
        return;
      case "template": // F14
        for (const x of e.exprs) walkExpr(x);
        return;
      case "tagged": // F14
        walkExpr(e.tag);
        walkExpr(e.quasi);
        return;
      case "spread": // F17
        walkExpr(e.arg);
        return;
      case "await": // F25-1
        walkExpr(e.arg);
        return;
      case "yield":
        if (e.arg !== null) walkExpr(e.arg);
        return;
      case "seq":
        e.exprs.forEach(walkExpr);
        return;
      default:
        return; // ident, lit, this, argumentsObject, func (separate frame)
    }
  };
  const walkStmts = (list: readonly Stmt[]): void => {
    for (const s of list) {
      visit.stmt?.(s);
      switch (s.k) {
        case "expr":
          walkExpr(s.expr);
          break;
        case "init":
          walkExpr(s.value);
          break;
        case "if":
          walkExpr(s.test);
          walkStmts(s.then);
          walkStmts(s.else);
          break;
        case "while":
          if (s.test !== undefined) walkExpr(s.test);
          walkStmts(s.body);
          break;
        case "do-while":
          walkExpr(s.test);
          walkStmts(s.body);
          break;
        case "for":
          if (s.init !== null) walkExpr(s.init);
          walkExpr(s.test);
          if (s.update !== null) walkExpr(s.update);
          walkStmts(s.body);
          break;
        case "for-in":
        case "for-of":
          walkExpr(s.left);
          walkExpr(s.right);
          walkStmts(s.body);
          break;
        case "classdecl": // F24-1
          walkExpr(s.value);
          break;
        case "labeled":
          walkStmts(s.body);
          break;
        case "return":
          if (s.arg !== null) walkExpr(s.arg);
          break;
        case "throw":
          walkExpr(s.arg);
          break;
        case "try":
          walkStmts(s.block);
          walkStmts(s.handler);
          break;
        case "switch":
          walkExpr(s.disc);
          for (const c of s.cases) {
            if (c.test !== null) walkExpr(c.test);
            walkStmts(c.body);
          }
          break;
        case "iife":
          walkStmts(s.body);
          break;
        default:
          break; // decl, func (separate frame), break, continue, directive, comment, raw
      }
    }
  };
  walkStmts(stmts);
}

// ---- fn-naming name-only shape (spec 05 section 4a), shared by fn-naming and closure-inline ----

/** An ASCII IdentifierName: printable as a bare key and after a dot. */
const NAME_ONLY_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** The emitter's own name classes (copy of fn-naming's
 *  `EMITTER_NAME_CLASS_RE`, D12a): a name-only key spelling one is quoted
 *  (`{"r0": f}["r0"]`, hunto-1214), so it never prints in an identifier
 *  position a text scanner or a later rename could read as the emitter's
 *  own register, label, env slot or scratch name. */
const NAME_ONLY_EMITTER_RE = /^(_fn\d+|_e\d+_\d+|r\d+(_\d+)?|__.*|_exc\d+|L\d+|__state\d+)$/;

/** Printed bare (`{ raw: f }.raw`) rather than quoted. */
const nameOnlyBare = (raw: string): boolean => NAME_ONLY_IDENT_RE.test(raw) && !NAME_ONLY_EMITTER_RE.test(raw);

/** A double-quoted pure-ASCII literal for `s`: `\\\\`, `\\"`, and `\\uNNNN`
 *  for every other code unit outside 0x20-0x7e, lone surrogates included
 *  (`src/emit/names.ts` `quote` is not importable from a rung). */
function nameOnlyQuote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x5c) out += "\\\\";
    else if (c === 0x22) out += '\\"';
    else if (c < 0x20 || c >= 0x7f) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += s[i];
  }
  return out + '"';
}

/** Inverse of `nameOnlyQuote` (only its own escapes), else `null`. */
function nameOnlyUnquote(text: string): string | null {
  if (!/^"(?:[^"\\]|\\["\\]|\\u[0-9a-f]{4})*"$/.test(text)) return null;
  return text.slice(1, -1).replace(/\\(["\\]|u[0-9a-f]{4})/g, (_m, g: string) => (g.length === 1 ? g : String.fromCharCode(parseInt(g.slice(1), 16))));
}

/** `{ raw: <fn> }.raw`; a `raw` that is not an ASCII IdentifierName
 *  (`a-b`, `01`, a lone surrogate) or spells an emitter name class (`r0`,
 *  `L2`, `_e1_0`, `__x`) is quoted: `{ "a-b": <fn> }["a-b"]`.
 *  NamedEvaluation gives `.name` the key's string value either way. */
export function nameOnlyExpr(raw: string, fn: Expr & { readonly k: "func" }): Expr {
  const bare = nameOnlyBare(raw);
  const text = bare ? raw : nameOnlyQuote(raw);
  return {
    k: "member",
    obj: { k: "object", props: [{ key: text, computed: false, value: { ...fn, name: null } }] },
    prop: { k: "lit", text },
    computed: !bare,
  };
}

/** The `func` a `{ raw: function () {...} }.raw` (or quoted
 *  `{ "r": function () {...} }["r"]`) node wraps, else `null`. */
export function unwrapNameOnly(e: Expr): { readonly raw: string; readonly fn: Expr & { readonly k: "func" } } | null {
  if (e.k !== "member" || e.prop.k !== "lit" || e.obj.k !== "object") return null;
  const props = e.obj.props;
  if (props.length !== 1) return null;
  const p = props[0]!;
  if ("k" in p || p.computed || p.key !== e.prop.text) return null;
  if (p.value.k !== "func" || p.value.name !== null || p.value.sameFrame === true) return null;
  if (!e.computed) return NAME_ONLY_IDENT_RE.test(p.key) ? { raw: p.key, fn: p.value } : null;
  const raw = nameOnlyUnquote(p.key);
  if (raw === null || nameOnlyBare(raw) || nameOnlyQuote(raw) !== p.key) return null;
  return { raw, fn: p.value };
}


// ---------------------------------------------------------------------------
// Seeded constructor define (hunt9-1214, constructs/1045) and the closed
// initialiser test (spec 24 section 1.7.2). Shared by `ctor-this` (writer),
// `private-fields` and `public-fields` (readers): passes may not import each
// other (D12a), and a reader matching through its own copy of the text would
// drift from the writer (the `newObjectParent`/`isNewObjectParentOf` rule).
// ---------------------------------------------------------------------------

type ObjectExpr = Extract<Expr, { k: "object" }>;

const objectCall = (name: string, args: readonly Expr[]): Expr => ({ k: "call", callee: { k: "member", obj: { k: "ident", name: "Object" }, prop: { k: "lit", text: name }, computed: false }, args });

/** `Object.defineProperties(this, Object.getOwnPropertyDescriptors(seed))`:
 *  `ctor-this`'s fold of a base constructor's `NewObjectWithBufferAndParent`
 *  seed onto the real `this` -- a define per key, as the VM's are. */
export function seededDefine(seed: ObjectExpr): Stmt {
  const s: Stmt = { k: "expr", expr: objectCall("defineProperties", [{ k: "this" }, objectCall("getOwnPropertyDescriptors", [seed])]) };
  SEEDED.add(s);
  return s;
}

/** Statements `seededDefine` built (review of public-fields-1214, F1): a
 *  user's own `Object.defineProperties(this, Object.getOwnPropertyDescriptors(
 *  {...}))` prints identically but is two real calls, never a seed. A rung
 *  that rebuilds the statement loses the brand, which only makes the reader
 *  more conservative. */
const SEEDED = new WeakSet<Stmt>();

/** The seed literal of a statement `seededDefine` wrote, or null. */
export function seededDefineOf(s: Stmt): ObjectExpr | null {
  if (s.k !== "expr" || !SEEDED.has(s)) return null;
  const isObjectCall = (e: Expr, name: string, n: number): e is Extract<Expr, { k: "call" }> =>
    e.k === "call" && e.args.length === n && e.callee.k === "member" && !e.callee.computed && e.callee.obj.k === "ident" && e.callee.obj.name === "Object" && e.callee.prop.k === "lit" && e.callee.prop.text === name;
  const outer = s.expr;
  if (!isObjectCall(outer, "defineProperties", 2) || outer.args[0]!.k !== "this") return null;
  const inner = outer.args[1]!;
  if (!isObjectCall(inner, "getOwnPropertyDescriptors", 1)) return null;
  const seed = inner.args[0]!;
  return seed.k === "object" ? seed : null;
}

/** Every name a constructor body binds or writes: its params, `decl`/`init`
 *  names, nested function declaration names, catch params, any assignment
 *  target, plus `arguments` (spec 24 section 1.7.2, the `local` set). */
export function ctorLocals(ctor: readonly Stmt[], params: readonly string[]): Set<string> {
  const local = new Set<string>(params);
  local.add("arguments");
  walk(ctor, {
    stmt: (t) => {
      if (t.k === "decl") for (const n of t.names) local.add(n);
      else if (t.k === "init") local.add(t.name);
      else if (t.k === "func") local.add(t.name);
      else if (t.k === "try" && t.param !== null) local.add(t.param);
    },
    expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident") local.add(e.target.name);
    },
  });
  return local;
}

/** True when moving `init` out of the constructor into a class-field
 *  initialiser cannot change what it reads: it names nothing in
 *  `ctorLocals(ctor, params)` and no `arguments` object, `super` or
 *  `new.target` (a field initialiser runs in the class scope, where a
 *  constructor register does not exist -- docs/BUGS.md 2026-11-24). */
export function closedInitialiser(init: Expr, ctor: readonly Stmt[], params: readonly string[]): boolean {
  const local = ctorLocals(ctor, params);
  let closed = true;
  walk([{ k: "expr", expr: init }], {
    expr: (e) => {
      if (e.k === "ident" && local.has(e.name)) closed = false;
      else if (e.k === "argumentsObject") closed = false;
      else if (e.k === "lit" && (e.text === "super" || e.text === "new.target")) closed = false;
    },
  });
  return closed;
}
// Register liveness module (landing LV1, src/passes/liveness.ts); rungs import it from here (D12a).
export { edit, liveAfter, regDeadAfter, regDeadAfterTail, regThrowLive, uses, type LiveViolation, type LiveViolationKind } from "./liveness.ts";
import { setLivenessFrame } from "./liveness.ts";
// Its test switches (setLivenessStrict, livenessStrayQueries, ...) are not rung API: tests import ./liveness.ts directly.
