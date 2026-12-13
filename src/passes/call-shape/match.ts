// call-shape matcher — docs/LOWERING-CATALOGUE.md row R3,
// docs/specs/passes/04-call-shape.md §4.
//
// Site = one statement list `L` (`ctx.fnBody` reachable, innermost first).
// Unlike expr-rebuild/global-access (whose idiom lives at one fixed field of
// one statement), a `Reflect.apply`/`Reflect.construct`/helper call can sit
// anywhere in an expression tree, so `collectCandidates` walks every
// statement's own expression fields in pre-order (never descending into a
// nested `func` body or a nested `Stmt[]` — both are separate `stmtLists`
// sites) and `classifyNode` is total over any `call` node reachable that
// way: for a node whose callee is not one of the four recognised shapes it
// answers "not-a-call-shape-site" (match/​check both treat that the same as
// "keep scanning", never surfaced as a real abandonment); for a recognised
// shape it always resolves to either a rule + replacement or one of the
// named §7 refuse reasons.
import type { Expr, Stmt } from "../ast.ts";
import { identUses, isHelperCall, isPure, isRegisterName, propParts } from "../ast.ts";
import { applyReplacement } from "./rewrite.ts";
import type { Match, PassContext } from "../types.ts";
import type { ModuleView } from "../tree.ts";

export type CallShapeRule = "R3a" | "R3b" | "R3c" | "R3d" | "R3e" | "R3f" | "R3j" | "R3l";

export type RefuseReason = "dynamic-args" | "impure-callee" | "unproven-this" | "member-callee-with-undefined-this" | "explicit-new-target" | "duplicated-construct-callee" | "helper-arity" | "not-a-call-shape-site";

export interface CallShapeSite {
  readonly rule: CallShapeRule;
  readonly stmtIndex: number;
  /** The exact `call` node being replaced — identity, not shape, is how
   *  `rewrite`/`check` find it again inside `list[stmtIndex]`. */
  readonly target: Expr;
  readonly replacement: Expr;
  /** R3e only: `list[from..to]` (inclusive) is replaced by `stmts`. */
  readonly splice?: { readonly from: number; readonly to: number; readonly stmts: readonly Stmt[] };
}

export type CallShapeMatch = Match<readonly Stmt[], CallShapeSite>;

export type ClassifyResult = { readonly ok: true; readonly rule: CallShapeRule; readonly replacement: Expr } | { readonly ok: false; readonly reason: RefuseReason };

// ---------------------------------------------------------------------------
// §3 — the four recognised callee shapes.
// ---------------------------------------------------------------------------

/** `Reflect.apply`/`Reflect.construct` — `member(ident "Reflect", lit name,
 *  computed:false)` exactly (never by argument position). */
function isReflectMember(e: Expr, name: "apply" | "construct"): boolean {
  return e.k === "member" && !e.computed && e.obj.k === "ident" && e.obj.name === "Reflect" && e.prop.k === "lit" && e.prop.text === name;
}

type Variant = "apply" | "construct" | "helper-call" | "helper-apply";

function variantOf(e: Expr): Variant | null {
  if (e.k !== "call") return null;
  if (isReflectMember(e.callee, "apply")) return "apply";
  if (isReflectMember(e.callee, "construct")) return "construct";
  if (isHelperCall(e, "__hbc_b_functionPrototypeCall")) return "helper-call";
  if (isHelperCall(e, "__hbc_b_functionPrototypeApply")) return "helper-apply";
  return null;
}

// ---------------------------------------------------------------------------
// §4 common preconditions.
// ---------------------------------------------------------------------------

/** `e` is `{k:"array", elements}` with no `k:"seq"` element — the one shape
 *  R3a/R3b/R3c's argument-list operand may take (§4: a spread already
 *  materialised into an identifier, or an element that is itself a `seq`,
 *  means the arity is not statically enumerable at print time). `null` for
 *  anything else — the caller reports `dynamic-args`. */
function extractArgsArray(e: Expr): readonly Expr[] | null {
  if (e.k !== "array") return null;
  if (e.elements.some((el) => el.k === "seq")) return null;
  return e.elements;
}

/** `e` is `ident`, `lit`, or a `member` chain built only from `ident`/`lit`/
 *  further such `member`s (§4: "F is ident, or a member chain over
 *  ident/lit"). Anything containing a `call`, `new`, `assign` or `unary
 *  delete` — indeed anything but `member`/`ident`/`lit` at all — fails this,
 *  which is exactly the set of shapes able to reorder or duplicate an
 *  observable effect if evaluated an extra time. */
export function isSimpleCalleeChain(e: Expr): boolean {
  if (e.k === "ident" || e.k === "lit") return true;
  if (e.k !== "member") return false;
  return isSimpleCalleeChain(e.obj) && (!e.computed || isSimpleCalleeChain(e.prop));
}

/** `e` prints as a bare `eval` identifier: `eval(s)` would be a *direct*
 *  eval (caller's scope), which `Reflect.apply(eval, undefined, [s])` is not. */
function isBareEval(e: Expr): boolean {
  return e.k === "ident" && e.name === "eval";
}

/** `e` is, or is a call/member link continuing, an optional chain
 *  (`f?.()`, `a?.b`, `a?.b()`): appending `(args)` would extend the chain, so
 *  a nullish base would short-circuit to `undefined` where `Reflect.apply`
 *  throws. */
function continuesOptionalChain(e: Expr): boolean {
  if (e.k === "optcall" || e.k === "optmember") return true;
  if (e.k === "call") return continuesOptionalChain(e.callee);
  if (e.k === "member") return continuesOptionalChain(e.obj);
  return false;
}

/** R3a's callee (spec 04 section 4, "R3a any-callee"): anything but a
 *  `member` (which would make the member's object `this`; that is R3b/R3f),
 *  an optional chain, or a bare `eval`. */
function isPlainCallCallee(F: Expr): boolean {
  return F.k !== "member" && !continuesOptionalChain(F) && !isBareEval(F);
}

/** R3a's `T`: the literal `undefined`, or a register every one of whose
 *  writes in `fnBody` is the literal `undefined` (§4; R3h widened "exactly
 *  one write" to "at least one, all `undefined`"). Any write
 *  of another value, anywhere, refuses here; a register reused for scratch
 *  is R3i's local reaching-write question (`isLocallyUndefinedThis`).
 *
 *  §4's literal text also asks for "no nested-closure read" on `t.name`
 *  (`identUses(fnBody, t.name).nested === 0`); that check is gone —
 *  `t.name` is a register (just proven above), and Hermes restarts register
 *  numbering per function, so a nested `func` body's own mention of the same
 *  number is provably that closure's own, unrelated local, never a read of
 *  *this* frame's `t`. A genuine capture would show up as a distinct,
 *  collision-free env-slot name (`_e<env>_<slot>`), never as the raw
 *  register — see `IdentUses.nested`'s doc in `../ast.ts`. This was the
 *  `21-iife-closures` gap recorded in `the status notes`/`AGENT-LOG.md`: every
 *  `this`-holding register in a closure-bearing function coincidentally
 *  collides with some nested closure's own numbering, so the literal-§4
 *  check refused `unproven-this` on every single site there. */
export function isProvenUndefinedThis(t: Expr, fnBody: readonly Stmt[], oracle: RegisterWriteOracle = SUMMARY_ORACLE): boolean {
  if (t.k === "lit" && t.text === "undefined") return true;
  if (t.k !== "ident" || !isRegisterName(t.name)) return false;
  const f = oracle.list(fnBody, t.name);
  return !f.opaque && f.writes >= 1 && f.notUndefined === 0;
}

/** R3h (spec 04 section 4): every value `reg` is ever assigned anywhere in
 *  this frame -- `reg = v` at any expression depth, `let reg = v` -- or
 *  `null` when `reg` is written some way whose value is not a plain
 *  expression (a for-in/for-of target, a catch parameter, a destructuring
 *  target, or any other string field naming it). A bare `let reg;` is a
 *  write of `undefined` and adds nothing. A nested `func` is a separate
 *  register frame (see `isProvenUndefinedThis`'s doc) and is skipped.
 *  Deliberately a generic walk over every field, not the shared
 *  `registerStoreValues` (statement-level stores only): a proof that every
 *  write is `undefined` must not miss one hidden in an expression. */
/** R3i (spec 04 section 4): `t` is a register whose value at this call is
 *  `undefined` by the write that reaches it, even though the register is
 *  reused for other values elsewhere in the function. Statement lists are
 *  entered only at their head and run in order (JS has no goto: a `break`
 *  leaves a whole labelled statement, `continue` re-enters a loop at its own
 *  head), so the call statement `list[i]` is reached only by completing
 *  `list[i-1]`, ..., `list[k]`. Proven when the nearest earlier statement
 *  `list[k]` that writes `t` at all is exactly `t = undefined`, nothing in
 *  `list[k+1..i-1]` writes `t` at any depth, and the call statement itself
 *  writes `t` nowhere except as its own top-level assignment target (that
 *  store happens after the call). No such `k` in this list -> not proven
 *  (the enclosing list is not consulted). */
export function isLocallyUndefinedThis(t: Expr, at: SiteAt, oracle: RegisterWriteOracle = SUMMARY_ORACLE): boolean {
  if (t.k !== "ident" || !isRegisterName(t.name)) return false;
  const reg = t.name;
  const s = at.list[at.stmtIndex];
  if (s === undefined) return false;
  const own = s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg ? s.expr.value : s.k === "init" && s.name === reg ? s.value : s;
  const ownWrites = oracle.node(own, reg);
  if (ownWrites.opaque || ownWrites.writes !== 0) return false;
  for (let k = at.stmtIndex - 1; k >= 0; k--) {
    const w = at.list[k]!;
    if (w.k === "expr" && w.expr.k === "assign" && w.expr.target.k === "ident" && w.expr.target.name === reg) return w.expr.value.k === "lit" && w.expr.value.text === "undefined";
    const between = oracle.node(w, reg);
    if (between.opaque || between.writes !== 0) return false;
  }
  return false;
}

/** Object nodes (arrays included) the R3h/R3i write walk has entered, ever.
 *  Test instrumentation for the per-function cost bound; monotonic. */
export const registerWriteWalkStats = { nodes: 0 };

/** What R3h/R3i need to know about one register's writes in a subtree:
 *  `opaque` = written some way that is not a plain value (for-in/for-of
 *  target, catch parameter, any other string field naming it -- the walk's
 *  `null`); `writes` = number of plain-value writes; `notUndefined` = how many
 *  of those are not the literal `undefined`. Exactly the three facts the two
 *  callers read off `everyRegisterWrite`'s array (`null`, `length`,
 *  `every(lit undefined)`). */
export interface RegisterWriteFacts {
  readonly opaque: boolean;
  readonly writes: number;
  readonly notUndefined: number;
}

/** How a predicate learns a register's write facts: over a whole statement
 *  list, or over one node (a statement, or the call statement's own value). */
export interface RegisterWriteOracle {
  list(list: readonly Stmt[], reg: string): RegisterWriteFacts;
  node(node: object, reg: string): RegisterWriteFacts;
}

const NO_WRITES: RegisterWriteFacts = { opaque: false, writes: 0, notUndefined: 0 };
type WriteSummary = ReadonlyMap<string, RegisterWriteFacts>;
const EMPTY_SUMMARY: WriteSummary = new Map();

/** Statement kinds: a nested `Stmt[]`'s elements get their own memo entry,
 *  so a rewrite deep inside one statement re-walks only the rebuilt spine. */
const STMT_KINDS: ReadonlySet<unknown> = new Set(["expr", "decl", "init", "if", "while", "do-while", "for", "for-in", "for-of", "labeled", "break", "continue", "return", "throw", "try", "switch", "func", "classdecl", "directive", "iife", "comment", "raw"]);

const nodeSummaryMemo = new WeakMap<object, WriteSummary>();
const listSummaryMemo = new WeakMap<readonly unknown[], WriteSummary>();

/** Only register names are ever asked about (both predicates check
 *  `isRegisterName` first), so only they are recorded. */
function bump(out: Map<string, RegisterWriteFacts>, reg: string, opaque: boolean, writes: number, notUndefined: number): void {
  if (!isRegisterName(reg)) return;
  const c = out.get(reg) ?? NO_WRITES;
  out.set(reg, { opaque: c.opaque || opaque, writes: c.writes + writes, notUndefined: c.notUndefined + notUndefined });
}

function mergeInto(out: Map<string, RegisterWriteFacts>, from: WriteSummary, excluded: ReadonlySet<string> | null): void {
  for (const [reg, f] of from) if (excluded === null || !excluded.has(reg)) bump(out, reg, f.opaque, f.writes, f.notUndefined);
}

/** `everyRegisterWriteReference([node], reg)` for **every** `reg` at once,
 *  as facts, memoised on the node's identity. Sound to memoise: stage-B
 *  trees are immutable (a rewrite builds new nodes along the spine, see
 *  `spliceList` in `../ast.ts`), so a node object's writes never change.
 *
 *  One pass reproduces the per-register walk exactly. The walk's only
 *  register-dependent branches are (a) `init` whose `name` is the register
 *  -- it then visits `value` only, while every other register's generic
 *  branch visits all fields: so non-`value` object fields are walked with
 *  that name *excluded*, and a string field opaques every register but the
 *  name -- and (b) a for-in/for-of `left` ident naming it, which is opaque
 *  for that register and generic for the rest. A subtree a register is
 *  excluded from contributes nothing to it, which is all `excluded` does. */
function nodeWriteSummary(node: object): WriteSummary {
  if (Array.isArray(node)) return listWriteSummary(node);
  let memo = nodeSummaryMemo.get(node);
  if (memo !== undefined) return memo;
  const out = new Map<string, RegisterWriteFacts>();
  const isExcluded = (reg: string, excluded: ReadonlySet<string> | null): boolean => excluded !== null && excluded.has(reg);
  const visit = (v: unknown, excluded: ReadonlySet<string> | null, root: boolean): void => {
    if (v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      registerWriteWalkStats.nodes++;
      for (const x of v) {
        if (x !== null && typeof x === "object" && !Array.isArray(x) && STMT_KINDS.has((x as { k?: unknown }).k)) mergeInto(out, nodeWriteSummary(x), excluded);
        else visit(x, excluded, false);
      }
      return;
    }
    if (!root) {
      const hit = nodeSummaryMemo.get(v);
      if (hit !== undefined) {
        mergeInto(out, hit, excluded);
        return;
      }
    }
    registerWriteWalkStats.nodes++;
    const n = v as { readonly k?: unknown } & Record<string, unknown>;
    // A `sameFrame` resume closure is this frame's own body: its writes count
    // (00-LADDER "Resumable bodies"), as in the reference walk below.
    if (n.k === "func" && n.sameFrame !== true) return;
    if (n.k === "ident") return; // a read (writes are caught at their parent)
    if (n.k === "assign" && (n.target as Expr).k === "ident") {
      const t = (n.target as Expr & { k: "ident" }).name;
      if (!isExcluded(t, excluded)) bump(out, t, false, 1, isUndefinedLit(n.value) ? 0 : 1);
      visit(n.value, excluded, false);
      return;
    }
    if (n.k === "init" && typeof n.name === "string") {
      const name = n.name;
      if (!isExcluded(name, excluded)) bump(out, name, false, 1, isUndefinedLit(n.value) ? 0 : 1);
      let without: Set<string> | null = null;
      for (const [key, f] of Object.entries(n)) {
        if (typeof f === "string") {
          if (f !== name && !isExcluded(f, excluded)) bump(out, f, true, 0, 0);
        } else if (key === "value") visit(f, excluded, false);
        else if (f !== null && typeof f === "object") visit(f, (without ??= new Set([...(excluded ?? []), name])), false);
      }
      return;
    }
    if ((n.k === "for-in" || n.k === "for-of") && (n.left as Expr).k === "ident") {
      const l = (n.left as Expr & { k: "ident" }).name;
      if (!isExcluded(l, excluded)) bump(out, l, true, 0, 0);
    }
    for (const [key, f] of Object.entries(n)) {
      if (n.k === "decl" && key === "names") continue; // `let reg;` = undefined
      if (typeof f === "string") {
        if (!isExcluded(f, excluded)) bump(out, f, true, 0, 0);
      } else visit(f, excluded, false);
    }
  };
  visit(node, null, true);
  memo = out.size === 0 ? EMPTY_SUMMARY : out;
  nodeSummaryMemo.set(node, memo);
  return memo;
}

/** A list's summary: the fold of its elements' memoised summaries (the walk
 *  is a plain left-to-right accumulation, and the facts are order-free),
 *  memoised on the list's identity -- the driver hands every `match` call of
 *  one iteration the same `ctx.fnBody`, so all sites share one fold. */
function listWriteSummary(list: readonly unknown[]): WriteSummary {
  let memo = listSummaryMemo.get(list);
  if (memo !== undefined) return memo;
  registerWriteWalkStats.nodes++;
  const out = new Map<string, RegisterWriteFacts>();
  for (const x of list) if (x !== null && typeof x === "object") mergeInto(out, nodeWriteSummary(x), null);
  memo = out.size === 0 ? EMPTY_SUMMARY : out;
  listSummaryMemo.set(list, memo);
  return memo;
}

function isUndefinedLit(v: unknown): boolean {
  const e = v as Expr;
  return e.k === "lit" && e.text === "undefined";
}

export const SUMMARY_ORACLE: RegisterWriteOracle = {
  list: (list, reg) => listWriteSummary(list).get(reg) ?? NO_WRITES,
  node: (node, reg) => nodeWriteSummary(node).get(reg) ?? NO_WRITES,
};

function factsOf(values: readonly Expr[] | null): RegisterWriteFacts {
  if (values === null) return { opaque: true, writes: 0, notUndefined: 0 };
  return { opaque: false, writes: values.length, notUndefined: values.filter((w) => !isUndefinedLit(w)).length };
}

/** Test-only: the original per-register walk, as an oracle, for the
 *  differential in `tests/gate/passes/call-shape-register-writes.test.ts`.
 *  `opaque` facts carry zero counts (the walk returns `null`), which every
 *  predicate treats identically to any count. */
export const REFERENCE_ORACLE: RegisterWriteOracle = {
  list: (list, reg) => factsOf(everyRegisterWriteReference(list, reg)),
  node: (node, reg) => factsOf(everyRegisterWriteReference([node as Stmt], reg)),
};

/** The original O(body) per-register walk, kept as the differential test's
 *  reference. Never called on the decompile path. */
export function everyRegisterWriteReference(fnBody: readonly Stmt[], reg: string): Expr[] | null {
  const values: Expr[] = [];
  let opaque = false;
  const visit = (node: unknown): void => {
    if (opaque || node === null || typeof node !== "object") return;
    registerWriteWalkStats.nodes++;
    if (Array.isArray(node)) {
      for (const x of node) visit(x);
      return;
    }
    const n = node as { readonly k?: unknown } & Record<string, unknown>;
    // A `sameFrame` resume closure is this frame's own body (its registers
    // are these registers): its writes count (00-LADDER "Resumable bodies").
    if (n.k === "func" && n.sameFrame !== true) return;
    if (n.k === "ident") return; // a read (writes are caught at their parent)
    if (n.k === "assign" && (n.target as Expr).k === "ident") {
      if ((n.target as Expr & { k: "ident" }).name === reg) values.push(n.value as Expr);
      visit(n.value);
      return;
    }
    if (n.k === "init" && n.name === reg) {
      values.push(n.value as Expr);
      visit(n.value);
      return;
    }
    if ((n.k === "for-in" || n.k === "for-of") && (n.left as Expr).k === "ident" && (n.left as Expr & { k: "ident" }).name === reg) {
      opaque = true;
      return;
    }
    for (const [key, v] of Object.entries(n)) {
      if (n.k === "decl" && key === "names") continue; // `let reg;` = undefined
      if (v === reg) {
        opaque = true;
        return;
      }
      visit(v);
    }
  };
  visit(fnBody);
  return opaque ? null : values;
}

// ---------------------------------------------------------------------------
// §4 per-rule classification.
// ---------------------------------------------------------------------------

function classifyReflectApply(node: Expr & { readonly k: "call" }, fnBody: readonly Stmt[], at?: SiteAt, facts?: CallShapeFacts): ClassifyResult {
  const undefinedThis = (T: Expr): boolean => isProvenUndefinedThis(T, fnBody) || (at !== undefined && isLocallyUndefinedThis(T, at));
  const [F, T, arr] = node.args;
  if (node.args.length !== 3 || F === undefined || T === undefined || arr === undefined) return { ok: false, reason: "dynamic-args" };
  const args = extractArgsArray(arr);
  if (args === null) return { ok: false, reason: "dynamic-args" };

  if (F.k === "member") {
    if (!isSimpleCalleeChain(F)) return { ok: false, reason: "impure-callee" };
    const O = F.obj;
    const sameIdent = O.k === "ident" && T.k === "ident" && T.name === O.name;
    if (sameIdent) return { ok: true, rule: "R3b", replacement: { k: "call", callee: F, args } };
    // R3f (spec 04 section 4): a member callee called with a proven-undefined
    // receiver is Babel's interop call `(0, O.p)(a...)`. The sequence makes
    // the callee a plain value, so `this` stays undefined; `O.p` is still the
    // first effect, exactly as in `Reflect.apply`'s argument order.
    if (undefinedThis(T)) return { ok: true, rule: "R3f", replacement: { k: "call", callee: { k: "seq", exprs: [{ k: "lit", text: "0" }, F] }, args } };
    return { ok: false, reason: "unproven-this" };
  }

  // R3a any-callee (spec 04 section 4, rtclass-1213 cause B): with `this`
  // proven undefined, a non-member callee of any shape (`g(a)`, `new G()`,
  // `(0, f)`, a function expression) fuses. `Reflect.apply(F, T, [a...])`
  // evaluates `F`, then `T` (a literal or register: no effect), then the
  // args, then calls -- exactly `F(a...)`'s order; the printer parenthesises
  // the callee by precedence. Only R3j/R3l (ident callees) need the simple
  // chain, so they keep the old guard.
  if (isPlainCallCallee(F) && undefinedThis(T)) return { ok: true, rule: "R3a", replacement: { k: "call", callee: F, args } };
  if (!isSimpleCalleeChain(F) || isBareEval(F)) return { ok: false, reason: "impure-callee" };
  if (isThisFreeSlotCall(F, T, facts)) return { ok: true, rule: "R3j", replacement: { k: "call", callee: F, args } };
  if (at !== undefined && isThisFreeSlotRegisterCall(F, T, at, facts)) return { ok: true, rule: "R3l", replacement: { k: "call", callee: F, args } };
  return { ok: false, reason: "unproven-this" };
}

/** Module-level facts `classifyNode` may consult: `ctx.module` (src/passes/tree.ts). */
export type CallShapeFacts = Pick<ModuleView, "thisFreeSlot">;

const ENV_SLOT_NAME = /^_e(\d+)_(\d+)$/;

/** R3j (spec 04 section 4): the callee is env slot `_eN_k`, the framework
 *  proved every value ever stored there a closure that never reads `this`
 *  (`ModuleView.thisFreeSlot`), and the receiver is pure (a literal or a
 *  register), so dropping it drops no effect and `0` vs `undefined` is
 *  unobservable to the callee. */
function isThisFreeSlotCall(F: Expr, T: Expr, facts: CallShapeFacts | undefined): boolean {
  if (F.k !== "ident" || facts?.thisFreeSlot === undefined) return false;
  if (!(T.k === "lit" || (T.k === "ident" && isRegisterName(T.name)))) return false;
  const m = ENV_SLOT_NAME.exec(F.name);
  return m !== null && facts.thisFreeSlot(Number(m[1]), Number(m[2]));
}

/** R3l (spec 04 section 4): the callee is a register whose value at this
 *  call is a load of env slot `_eN_k` proved this-free, by the same local
 *  reaching-write argument as R3i (`isLocallyUndefinedThis`): the nearest
 *  earlier statement of the call's own list that writes `F` is exactly
 *  `F = _eN_k`, nothing between writes `F`, and the call statement writes
 *  `F` only as its own top-level target. Stores into the slot between the
 *  load and the call need no check: the fact covers every store ever made,
 *  so the register holds a this-free closure (or `undefined`/empty) whichever
 *  store it saw. */
function isThisFreeSlotRegisterCall(F: Expr, T: Expr, at: SiteAt, facts: CallShapeFacts | undefined): boolean {
  if (F.k !== "ident" || !isRegisterName(F.name) || facts?.thisFreeSlot === undefined) return false;
  if (!(T.k === "lit" || (T.k === "ident" && isRegisterName(T.name)))) return false;
  const reg = F.name;
  const s = at.list[at.stmtIndex];
  if (s === undefined) return false;
  const own = s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg ? s.expr.value : s.k === "init" && s.name === reg ? s.value : s;
  const ownWrites = SUMMARY_ORACLE.node(own, reg);
  if (ownWrites.opaque || ownWrites.writes !== 0) return false;
  for (let k = at.stmtIndex - 1; k >= 0; k--) {
    const w = at.list[k]!;
    const value = w.k === "expr" && w.expr.k === "assign" && w.expr.target.k === "ident" && w.expr.target.name === reg ? w.expr.value : w.k === "init" && w.name === reg ? w.value : undefined;
    if (value !== undefined) {
      const m = value.k === "ident" ? ENV_SLOT_NAME.exec(value.name) : null;
      return m !== null && facts.thisFreeSlot(Number(m[1]), Number(m[2]));
    }
    const between = SUMMARY_ORACLE.node(w, reg);
    if (between.opaque || between.writes !== 0) return false;
  }
  return false;
}

function classifyReflectConstruct(node: Expr & { readonly k: "call" }): ClassifyResult {
  const C = node.args[0];
  const arr = node.args[1];
  const NT = node.args[2];
  if (node.args.length < 2 || node.args.length > 3 || C === undefined || arr === undefined) return { ok: false, reason: "dynamic-args" };
  const args = extractArgsArray(arr);
  if (args === null) return { ok: false, reason: "dynamic-args" };
  if (!isSimpleCalleeChain(C)) return { ok: false, reason: "impure-callee" };
  if (NT !== undefined) {
    if (JSON.stringify(NT) !== JSON.stringify(C)) return { ok: false, reason: "explicit-new-target" };
    // Same syntactic new-target as the callee: `new C(args)` evaluates `C`
    // ONCE, but `Reflect.construct(C, args, C)` evaluates it TWICE (once as
    // target, once as new-target). Free only when `C` is an identifier/
    // register — re-reading an identifier is side-effect-free. A member
    // callee (`a.b`) is NOT free to re-evaluate: a getter or Proxy trap on
    // `b` would fire once instead of twice, an observable behaviour change
    // the recompute-and-compare `check` cannot see (it re-derives the same
    // verdict from the same rule, so it agrees with a bug in the rule
    // itself). See a removed report H1.
    if (C.k !== "ident") return { ok: false, reason: "duplicated-construct-callee" };
  }
  return { ok: true, rule: "R3c", replacement: { k: "new", callee: C, args } };
}

function classifyHelperCall(node: Expr & { readonly k: "call" }): ClassifyResult {
  if (node.args.length < 2) return { ok: false, reason: "helper-arity" };
  const [F, T, ...rest] = node.args;
  if (!isSimpleCalleeChain(F!)) return { ok: false, reason: "impure-callee" };
  const callee: Expr = { k: "member", obj: F!, prop: { k: "lit", text: "call" }, computed: false };
  return { ok: true, rule: "R3d", replacement: { k: "call", callee, args: [T!, ...rest] } };
}

function classifyHelperApply(node: Expr & { readonly k: "call" }): ClassifyResult {
  if (node.args.length !== 3) return { ok: false, reason: "helper-arity" };
  const [F, T, arr] = node.args;
  if (!isSimpleCalleeChain(F!)) return { ok: false, reason: "impure-callee" };
  const callee: Expr = { k: "member", obj: F!, prop: { k: "lit", text: "apply" }, computed: false };
  return { ok: true, rule: "R3d", replacement: { k: "call", callee, args: [T!, arr!] } };
}

/** Total over any `Expr`: recognises the four callee shapes and, for a
 *  recognised one, fully re-derives the verdict from `node`/`fnBody` alone —
 *  no captured `match` data is ever trusted (`check.ts` calls this again on
 *  `before`, exactly as `match` does). */
/** Where a candidate sits: its own statement list and statement index, for
 *  R3i's local reaching-write proof (spec 04 section 4). Optional so a
 *  caller with only a bare node keeps the whole-function R3a/R3h proof. */
export interface SiteAt {
  readonly list: readonly Stmt[];
  readonly stmtIndex: number;
}

export function classifyNode(node: Expr, fnBody: readonly Stmt[], at?: SiteAt, facts?: CallShapeFacts): ClassifyResult {
  const variant = variantOf(node);
  if (variant === null) return { ok: false, reason: "not-a-call-shape-site" };
  const call = node as Expr & { readonly k: "call" };
  switch (variant) {
    case "apply":
      return classifyReflectApply(call, fnBody, at, facts);
    case "construct":
      return classifyReflectConstruct(call);
    case "helper-call":
      return classifyHelperCall(call);
    case "helper-apply":
      return classifyHelperApply(call);
  }
}

// ---------------------------------------------------------------------------
// §4 site enumeration — pre-order over one statement list, never crossing
// into a nested `Stmt[]` (a separate `stmtLists` site) or a nested `func`
// body (a separate frame).
// ---------------------------------------------------------------------------

/** The `Expr` fields directly on `s` (mirrors `global-access`/`expr-rebuild`'s
 *  own `topLevelExprFields`/`topLevelExprOf`). */
function exprFieldsOf(s: Stmt): readonly Expr[] {
  switch (s.k) {
    case "expr":
      return [s.expr];
    case "init":
      return [s.value];
    case "if":
      return [s.test];
    case "while":
      return s.test !== undefined ? [s.test] : [];
    case "do-while":
      return [s.test];
    case "for":
      return [s.init, s.test, s.update].filter((x): x is Expr => x !== null);
    case "return":
      return s.arg !== null ? [s.arg] : [];
    case "throw":
      return [s.arg];
    case "switch":
      return [s.disc];
    default:
      return []; // decl, break, continue, labeled, try, switch-body, func, iife: no own field
  }
}

export interface CandidateSite {
  readonly stmtIndex: number;
  readonly node: Expr;
}

function collectFromExpr(e: Expr, stmtIndex: number, out: CandidateSite[]): void {
  if (e.k === "call") out.push({ stmtIndex, node: e });
  switch (e.k) {
    case "member":
      collectFromExpr(e.obj, stmtIndex, out);
      if (e.computed) collectFromExpr(e.prop, stmtIndex, out);
      return;
    case "call":
    case "new":
      collectFromExpr(e.callee, stmtIndex, out);
      e.args.forEach((a) => collectFromExpr(a, stmtIndex, out));
      return;
    case "bin":
    case "logical":
      collectFromExpr(e.left, stmtIndex, out);
      collectFromExpr(e.right, stmtIndex, out);
      return;
    case "unary":
      collectFromExpr(e.arg, stmtIndex, out);
      return;
    case "assign":
      collectFromExpr(e.target, stmtIndex, out);
      collectFromExpr(e.value, stmtIndex, out);
      return;
    case "cond":
      collectFromExpr(e.test, stmtIndex, out);
      collectFromExpr(e.then, stmtIndex, out);
      collectFromExpr(e.else, stmtIndex, out);
      return;
    case "array":
      e.elements.forEach((x) => collectFromExpr(x, stmtIndex, out));
      return;
    case "object":
      e.props.forEach((p) => propParts(p).forEach((q) => collectFromExpr(q, stmtIndex, out)));
      return;
    case "spread": // F17
      collectFromExpr(e.arg, stmtIndex, out);
      return;
    case "seq":
      e.exprs.forEach((x) => collectFromExpr(x, stmtIndex, out));
      return;
    default:
      return; // ident, lit, this, argumentsObject, func (separate frame)
  }
}

/** Every `call` node reachable from `list`, in pre-order, tagged with its
 *  owning statement's index — a `call` that is not one of the four
 *  recognised shapes is still collected (so a nested candidate inside a
 *  plain call's arguments is still found), `classifyNode` just answers
 *  `not-a-call-shape-site` for it. */
export function collectCandidates(list: readonly Stmt[]): readonly CandidateSite[] {
  const out: CandidateSite[] = [];
  list.forEach((s, stmtIndex) => {
    for (const field of exprFieldsOf(s)) collectFromExpr(field, stmtIndex, out);
  });
  return out;
}

export function match(list: readonly Stmt[], ctx: PassContext): CallShapeMatch | null {
  const fnBody = ctx.fnBody ?? list;
  for (const c of collectCandidates(list)) {
    const result = classifyNode(c.node, fnBody, { list, stmtIndex: c.stmtIndex }, ctx.module);
    if (result.ok) {
      return {
        root: list,
        nodes: [list],
        data: { rule: result.rule, stmtIndex: c.stmtIndex, target: c.node, replacement: result.replacement },
        at: { functionIndex: ctx.functionIndex, offset: c.stmtIndex },
      };
    }
  }
  const r3e = matchCondArg(list, fnBody);
  if (r3e !== null) return { root: list, nodes: [list], data: r3e, at: { functionIndex: ctx.functionIndex, offset: r3e.stmtIndex } };
  return null;
}

// ---------------------------------------------------------------------------
// R3e (spec 04 section 9) -- the callee read separated from its call by the
// arguments' own control flow: `F = R.P; <args>; Reflect.apply(F, R, [A...])`
// -> `R.P((<args as expressions>, A1), A2, ...)`.
// ---------------------------------------------------------------------------

/** A register or literal: evaluating it observes nothing (no getter, no
 *  coercion, no TDZ), so a call evaluated after it is still the first effect. */
function isFreeOperand(e: Expr): boolean {
  return e.k === "lit" || (e.k === "ident" && isRegisterName(e.name));
}

/** The `Reflect.apply` call `s` evaluates FIRST, else null: the statement
 *  value, an assignment's value, an `if` test, a `throw` argument or a
 *  `switch` discriminant, descending through whatever ECMAScript evaluates
 *  first (a member's object, a binary operator's or `&&`/`||`/`??`'s left
 *  operand, a unary operand) and past free operands (`isFreeOperand`): a
 *  computed member's register object, a binary operator's register/literal
 *  left operand, an assignment target `rO.p` / `rO[rK]` / `rO[lit]` (its
 *  reference holds only bindings; the key's ToPropertyKey happens at the
 *  store, after the value — ES2025 and both engines). Every register read
 *  that way before the call is pushed on `readFirst`: R3e must not move a
 *  write of it into the call's argument. */
function leadingCall(s: Stmt, assigned: string[] = [], readFirst: string[] = []): (Expr & { readonly k: "call" }) | null {
  let e: Expr | null = s.k === "expr" ? s.expr : s.k === "init" ? s.value : s.k === "return" ? s.arg : s.k === "if" ? s.test : s.k === "throw" ? s.arg : s.k === "switch" ? s.disc : null;
  const free = (x: Expr): boolean => {
    if (!isFreeOperand(x)) return false;
    if (x.k === "ident") readFirst.push(x.name);
    return true;
  };
  while (e !== null) {
    if (e.k === "call") return isReflectMember(e.callee, "apply") ? e : null;
    if (e.k === "assign" && e.target.k === "ident") {
      assigned.push(e.target.name);
      e = e.value;
    } else if (e.k === "assign" && e.target.k === "member" && e.target.obj.k === "ident" && (!e.target.computed || isFreeOperand(e.target.prop)) && free(e.target.obj)) {
      if (e.target.computed) free(e.target.prop);
      e = e.value;
    } else if (e.k === "member") e = e.computed && free(e.obj) ? e.prop : e.obj;
    // `x + call(...)`: a register or literal left operand evaluates nothing a
    // getter could observe, so the call is still the first effect.
    else if (e.k === "bin") e = free(e.left) ? e.right : e.left;
    else if (e.k === "logical") e = e.left;
    else if (e.k === "unary" && e.op !== "delete ") e = e.arg;
    else return null;
  }
  return null;
}

/** `call;`, `r = call;`, `let r = call;` or `return call;` exactly (the
 *  statement shapes the `method-read` rung re-fuses). */
function isWholeWork(s: Stmt, call: Expr): boolean {
  const e = s.k === "expr" ? (s.expr.k === "assign" && s.expr.target.k === "ident" ? s.expr.value : s.expr) : s.k === "return" ? s.arg : s.k === "init" ? s.value : null;
  return e === call;
}

function isBreakTo(s: Stmt | undefined, label: string): boolean {
  return s !== undefined && s.k === "break" && s.label === label;
}

/** `stmts` (the tail of a block labelled `label`, or one top-level statement
 *  when `label` is null) as expressions evaluated in the same order with the
 *  same effects: `if (C) break L; T...` is `C || (T...)`, a trailing
 *  `break L` ends the block, a nested labelled block is flattened the same
 *  way. Anything else (declarations, loops, other jumps) is null. */
function toExprs(stmts: readonly Stmt[], label: string | null): Expr[] | null {
  const out: Expr[] = [];
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    if (s.k === "expr") out.push(s.expr);
    else if (label !== null && isBreakTo(s, label)) return i === stmts.length - 1 ? out : null;
    else if (label !== null && s.k === "if" && s.then.length >= 1 && isBreakTo(s.then[s.then.length - 1], label) && s.else.length === 0) {
      const rest = toExprs(stmts.slice(i + 1), label);
      if (rest === null) return null;
      if (s.then.length > 1) {
        // `if (C) { T; break L; } E; break L;` is `C ? (T) : (E)` (`C && (T)` with no E).
        const then = toExprs(s.then, label);
        if (then === null || then.length === 0) return null;
        const seqOf = (es: readonly Expr[]): Expr => (es.length === 1 ? es[0]! : { k: "seq", exprs: es });
        out.push(rest.length === 0 ? { k: "logical", op: "&&", left: s.test, right: seqOf(then) } : { k: "cond", test: s.test, then: seqOf(then), else: seqOf(rest) });
        return out;
      }
      // `if (!C) break L; T` is `C && (T)`; `if (C) break L; T` is `C || (T)`.
      const negated = s.test.k === "unary" && s.test.op === "!";
      const test = negated && s.test.k === "unary" ? s.test.arg : s.test;
      out.push(rest.length === 0 ? s.test : { k: "logical", op: negated ? "&&" : "||", left: test, right: rest.length === 1 ? rest[0]! : { k: "seq", exprs: rest } });
      return out;
    } else if (s.k === "labeled") {
      const inner = toExprs(s.body, s.label);
      if (inner === null) return null;
      out.push(...inner);
    } else return null;
  }
  return out;
}

/** Any `break`/`continue` naming `label` inside `stmts`. */
function mentionsLabel(stmts: readonly Stmt[], label: string): boolean {
  return JSON.stringify(stmts).includes(`"label":${JSON.stringify(label)}`);
}

function isMemberOf(e: Expr, r: string): e is Expr & { readonly k: "member" } {
  return e.k === "member" && e.obj.k === "ident" && e.obj.name === r && isSimpleCalleeChain(e);
}

/** `F = R.P` exactly (or `let F = R.P` when `init`). */
function readOf(s: Stmt, f: string, r: string, init = false): (Expr & { readonly k: "member" }) | null {
  if (init && s.k === "init" && s.name === f) return isMemberOf(s.value, r) ? s.value : null;
  if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident" || s.expr.target.name !== f) return null;
  return isMemberOf(s.expr.value, r) ? s.expr.value : null;
}

/** `rN = _eX_Y` (a closure-env slot load into a register), else null. */
function symbolSlotLoad(e: Expr): string | null {
  return e.k === "assign" && e.target.k === "ident" && e.value.k === "ident" && /^_e\d+_\d+$/.test(e.value.name) ? e.target.name : null;
}

/** `x = O[rN]` or `O[rN]` for the register `rN`. */
function symbolKeyRead(e: Expr | undefined, reg: string): boolean {
  const v = e !== undefined && e.k === "assign" ? e.value : e;
  if (v === undefined) return false;
  if (v.k === "member" && v.computed && v.prop.k === "ident" && v.prop.name === reg) return true;
  // `src/emit/lower.ts`'s own-only private read `__hbc_privGet(o, sym)`
  // (review-1110 iife/private, fixture 342; fixture 112 is the shape).
  const k = isHelperCall(v, "__hbc_privGet") ? v.args[1] : undefined;
  return k !== undefined && k.k === "ident" && k.name === reg;
}

/** `F.apply(T, arguments)` (section 10, the `apply` diamond's generic arm):
 *  hermesc reifies the arguments object after reading `F.apply`, so R3e's
 *  sequence ends in `rA = arguments` (or the loose `__hbc_arguments(arguments)`
 *  copy) with the last argument `rA`. Sink that value into the argument:
 *  creating the object is unobservable, and everything it moves past (the
 *  other arguments) is pure, so not even a parameter write can change what it
 *  captures. rA must be read only there and die at the call. */
function sinkReifiedArguments(seq: readonly Expr[], args: readonly Expr[], stmt: Stmt, assigned: readonly string[], fnBody: readonly Stmt[]): { seq: Expr[]; args: Expr[] } | null {
  const last = seq[seq.length - 1];
  const tail = args[args.length - 1];
  if (last === undefined || tail === undefined || last.k !== "assign" || last.target.k !== "ident" || tail.k !== "ident" || tail.name !== last.target.name) return null;
  const a = tail.name;
  const v = last.value;
  const isReify = v.k === "argumentsObject" || (v.k === "call" && v.callee.k === "ident" && v.callee.name === "__hbc_arguments" && v.args.length === 1 && v.args[0]!.k === "argumentsObject");
  if (!isRegisterName(a) || !isReify) return null;
  if (!args.slice(0, -1).every(isPure)) return null;
  if (identUses([stmt], a).reads !== 1) return null;
  const u = identUses(fnBody, a);
  if (!(u.reads === 1 && u.writes === 1) && !assigned.includes(a)) return null;
  return { seq: seq.slice(0, -1), args: [...args.slice(0, -1), v] };
}

export function matchCondArg(list: readonly Stmt[], fnBody: readonly Stmt[]): CallShapeSite | null {
  for (let j = 1; j < list.length; j++) {
    const assigned: string[] = [];
    const readFirst: string[] = [];
    const call = leadingCall(list[j]!, assigned, readFirst);
    if (call === null || call.args.length !== 3) continue;
    const [F, R, arr] = call.args;
    if (F!.k !== "ident" || R!.k !== "ident" || !isRegisterName(F!.name) || !isRegisterName(R!.name) || F!.name === R!.name) continue;
    // Order with R3f: a provably-undefined receiver is R3f's (`(0, O.p)` keeps
    // `this` undefined); R3e applies only when R is the real receiver.
    if (isProvenUndefinedThis(R!, fnBody)) continue;
    const args = extractArgsArray(arr!);
    // `methodRead`: lower (spec 05 section 7.4) left this read unfused for
    // evaluation order and proved `F` dead after the call itself.
    const proven = call.methodRead === true;
    if (args === null || (args.length === 0 && !proven)) continue;
    const f = F!.name;
    const r = R!.name;
    // The value `F = R.P` stores must die at this call: F read once in it,
    // and either F used nowhere else or this statement overwrites F.
    const uses = identUses(fnBody, f);
    if (identUses([list[j]!], f).reads !== 1) continue;
    if (!(uses.reads === 1 && uses.writes === 1) && !assigned.includes(f) && !proven) continue;
    // The statement writing F, scanning back from the call.
    let k = j - 1;
    while (k >= 0 && identUses([list[k]!], f).writes === 0) k--;
    if (k < 0) continue;
    const def = list[k]!;
    let read: (Expr & { readonly k: "member" }) | null = readOf(def, f, r, true);
    let hoisted: readonly Stmt[] = [];
    // `let F = R.P` (reg-split declares a web at its first write): the fold
    // drops the read; the binding stays declared unless F is dead outside
    // the call.
    if (def.k === "init" && !(uses.reads === 1 && uses.writes === 1 && uses.nested === 0)) {
      if (def.kind === "const") continue;
      hoisted = [{ k: "decl", kind: def.kind, names: [f] }];
    }
    const seq: Expr[] = [];
    if (read === null) {
      if (def.k !== "labeled") continue;
      const i = def.body.findIndex((s) => readOf(s, f, r) !== null);
      if (i < 0) continue;
      read = readOf(def.body[i]!, f, r);
      hoisted = def.body.slice(0, i);
      // Hoisting the prefix out of the block must not move a block-scoped
      // declaration, nor a jump that would skip the read.
      if (mentionsLabel(hoisted, def.label) || hoisted.some((h) => h.k === "decl" || h.k === "init" || h.k === "func" || h.k === "classdecl")) continue;
      const tail = toExprs(def.body.slice(i + 1), def.label);
      if (tail === null) continue;
      seq.push(...tail);
    }
    const decls: Stmt[] = [];
    let ok = true;
    for (let m = k + 1; m < j && ok; m++) {
      const s = list[m]!;
      if (s.k === "init" && s.kind !== "const") {
        decls.push({ k: "decl", kind: s.kind, names: [s.name] });
        seq.push({ k: "assign", target: { k: "ident", name: s.name }, value: s.value });
        continue;
      }
      const e = toExprs([s], null);
      if (e === null) ok = false;
      else seq.push(...e);
    }
    if (!ok || read === null) continue;
    // An argument that loads a closure-env slot (a private-name symbol, say) stays
    // in statement form: private-fields folds `this[symbolSlot]` only there
    // (review "passes-roundtrip-integrate", fixture 112).
    if (seq.some((e, i) => symbolSlotLoad(e) !== null && symbolKeyRead(seq[i + 1], symbolSlotLoad(e)!))) continue;
    // `this` must be the value R held when P was read: no write to R between.
    if (seq.length > 0) {
      const mid: Stmt[] = [{ k: "expr", expr: { k: "seq", exprs: seq } }];
      const fu = identUses(mid, f);
      if (identUses(mid, r).writes !== 0 || fu.reads !== 0 || fu.writes !== 0) continue;
      // The call statement reads `readFirst` before the call; the moved
      // statements would now run after those reads.
      if (readFirst.some((n) => identUses(mid, n).writes !== 0)) continue;
    }
    if (args.length === 0 && seq.length > 0) continue;
    // A `methodRead` call with work in between is the `method-read` rung's
    // (spec 05 section 7.4), after `object-literal` has folded that work --
    // when that rung can take it: it re-fuses only a call that is its
    // statement's whole work. Any other leading position is R3e's.
    if (proven && seq.length > 0 && isWholeWork(list[j]!, call)) continue;
    const sunk = sinkReifiedArguments(seq, args, list[j]!, assigned, fnBody);
    if (sunk !== null) {
      seq.length = 0;
      seq.push(...sunk.seq);
    }
    const finalArgs = sunk?.args ?? args;
    const callArgs = seq.length === 0 ? finalArgs : [{ k: "seq", exprs: [...seq, finalArgs[0]!] } as Expr, ...finalArgs.slice(1)];
    const replacement: Expr = { k: "call", callee: read, args: callArgs };
    const newStmt = applyReplacement(list[j]!, call, replacement);
    return { rule: "R3e", stmtIndex: j, target: call, replacement, splice: { from: k, to: j, stmts: [...hoisted, ...decls, newStmt] } };
  }
  return null;
}
