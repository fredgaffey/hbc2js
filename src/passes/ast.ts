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
import type { Expr, Param, Stmt } from "../emit/ast.ts";
import { expr as printExprAt, printParseCheckSource } from "../emit/print.ts";
import type { AbandonedRecord, AppliedRecord, CheckResult, NullCertificate, Pass, PassContext } from "./types.ts";

// F8 gap (spec `docs/specs/passes/02-expr-rebuild.md`): a stage-B rung's
// `match`/`rewrite`/`check` signatures need to *name* `Stmt`/`Expr`, and
// `../../emit/ast.ts` is not on D12a's allowlist — only `../ast.ts` (this
// file) is. Without this re-export no stage-B rung could be typed at all.
export type { Expr, Param, Pattern, PatternElement, Stmt } from "../emit/ast.ts";
export { isNewObjectParentOf, p } from "../emit/ast.ts";
// Statement shape (one per-kind table of child lists and heads; review 2026-12-13 candidate 1).
export { childLists, childSlots, labelUses, mapChildLists } from "../emit/stmt-shape.ts";
import { childLists, mapChildLists } from "../emit/stmt-shape.ts";

/** A new statement kind must fail typecheck in the hand-written `walk` / `mapStmtChildren` switches. */
function assertNever(x: never): never {
  throw new Hbc2jsError(ErrorCode.E_INTERNAL, `unreachable statement kind: ${JSON.stringify(x)}`);
}
export type { Slot, SlotField } from "../emit/stmt-shape.ts";
import type { Pattern, PatternElement } from "../emit/ast.ts";

// docs/specs/passes/05-fn-naming.md §6 obligation 3 ("printing `before`, and
// printing `after` with the rename undone, is byte-identical — implement
// literally: `printProgram(before) === printProgram(renameIdent(after, to,
// from))`") needs `printProgram` itself, same D12a gap as the type re-export
// above: `../../emit/print.ts` is not on the allowlist, only this file is.
export { printProgram } from "../emit/print.ts";

/**
 * docs/specs/passes/20-object-literal.md §7 (c): `ObjectProp.key` (from
 * `src/emit/ast.ts`) is a plain string, printed verbatim inside `[...]`
 * when `computed` — the same contract `src/emit/print.ts`'s `classMemberKey`
 * relies on for a recovered class's computed member key (`ClassMember.key`
 * is a full `Expr` there). `object-literal` folds a `PutOwnByVal`/
 * `DefineOwnByVal` key *expression* — a register, a free-variable name, a
 * `member` chain, a call already inlined by `expr-rebuild`, … — into that
 * same string field, so it needs the identical ASSIGNMENT-precedence
 * render `classMemberKey` uses (bp `3`; `../emit/print.ts`'s own `ASSIGNMENT`,
 * not re-exported, so the literal bound is repeated here — same D12a gap
 * this file exists to close, one call site). Same D12a re-export shape as
 * `printProgram` above: a rung may never import `../emit/print.ts` itself.
 */
export function renderComputedKey(e: Expr): string {
  return printExprAt(e, 3);
}

// D20 (docs/specs/passes/08-jsx-recovery.md §3/§6): the `jsx` node's parts
// and its exact inverse, re-exported for the same D12a reason — the
// `jsx-recover` rung builds the node and its `check` lowers it back.
export type { JsxAttr, JsxChild, JsxFactory } from "../emit/ast.ts";
export { jsxToCall } from "../emit/ast.ts";
import type { JsxFactory } from "../emit/ast.ts";
import { jsxToCall } from "../emit/ast.ts";

/** Every sub-expression of a `jsx` node, in the order its call evaluates
 *  them: factory callee, tag, config fields (attrs and children in their
 *  original order), then the automatic runtime's key and trailing args. */
export function jsxParts(e: Extract<Expr, { k: "jsx" }>): readonly Expr[] {
  const out: Expr[] = [e.factory.callee, e.tag];
  const attrs = e.attrs.map((a) => ("spread" in a ? a.spread : a.value)).filter((x): x is Expr => x !== null);
  const children = e.children.map((c) => (c.k === "expr" ? c.expr : c.lit));
  if (e.factory.runtime === "automatic") {
    const at = e.factory.childrenAt ?? attrs.length;
    out.push(...attrs.slice(0, at), ...children, ...attrs.slice(at));
    if (e.factory.key !== null) out.push(e.factory.key);
    out.push(...e.factory.rest);
  } else {
    if (e.factory.nullProps !== null) out.push(e.factory.nullProps);
    out.push(...attrs, ...children);
  }
  return out;
}

export type { ClassMember } from "../emit/ast.ts";

/** F24-1: every sub-expression of a `class` node that is *evaluated when the
 *  class is defined*, in evaluation order: the `extends` expression, then per
 *  member its computed key and (for a field) its initialiser. A method body is
 *  not evaluated and is deliberately absent. */
export function classParts(e: Extract<Expr, { k: "class" }>): readonly Expr[] {
  const out: Expr[] = [];
  if (e.superClass !== null) out.push(e.superClass);
  for (const m of e.members) {
    if (m.computed) out.push(m.key);
    if (m.kind === "field" && m.value !== null) out.push(m.value);
  }
  return out;
}


// ---------------------------------------------------------------------------
// Canonical one-level child enumeration (walkaudit-1130).
//
// A pass's private expression walker that lists children by hand is how the
// a21 miscompile happened: object-literal folds `{[rN.State.X]: v}` and a
// walker that only read `p.value` never saw the key (fixture 681). Private
// walkers handle the kinds they care about and fall back to these two for
// every other kind, so a new field or kind is seen everywhere at once.
// `tests/gate/passes/expr-children.test.ts` checks both against a sentinel
// in every sub-expression slot of every kind.
// ---------------------------------------------------------------------------

/** One object-literal property's evaluated sub-expressions, in order: a
 *  spread's argument, or a computed key's expression and then the value. */
export function propParts(p: ObjectPropLike): readonly Expr[] {
  if ("k" in p) return [p.arg];
  return p.keyExpr === undefined ? [p.value] : [p.keyExpr, p.value];
}
type ObjectPropLike = Extract<Expr, { k: "object" }>["props"][number];

function patternParts(p: Pattern, out: Expr[]): void {
  const el = (x: PatternElement): void => {
    if (x.k === "hole") return;
    patternParts(x.target, out);
    if (x.k === "pel" && x.init !== undefined) out.push(x.init);
  };
  if (p.k === "pid") out.push({ k: "ident", name: p.name });
  else if (p.k === "parr") p.elements.forEach(el);
  else p.props.forEach((prop) => el(prop.value));
}

/** Every direct sub-expression of `e` evaluated in `e`'s own frame, in
 *  evaluation order. A `func` contributes nothing (its params and body run
 *  in a separate frame); a `class` contributes `classParts` (no method
 *  bodies); a `jsx` its `jsxParts`; a `destructure` its source, then each
 *  pattern target (a synthetic `ident`, the `walkPattern` convention -- a
 *  write, so a read-counting caller over-counts, never under-counts) and
 *  default initialiser. */
export function exprChildren(e: Expr): readonly Expr[] {
  switch (e.k) {
    case "member":
    case "optmember":
      return [e.obj, e.prop];
    case "call":
    case "optcall":
    case "new":
      return [e.callee, ...e.args];
    case "bin":
    case "logical":
      return [e.left, e.right];
    case "unary":
    case "spread":
    case "await":
      return [e.arg];
    case "yield":
      return e.arg === null ? [] : [e.arg];
    case "assign":
      return [e.target, e.value];
    case "cond":
      return [e.test, e.then, e.else];
    case "array":
      return e.elements;
    case "object":
      return e.props.flatMap((p) => propParts(p));
    case "seq":
    case "template":
      return e.exprs;
    case "tagged":
      return [e.tag, e.quasi];
    case "jsx":
      return e.tagDisplay === undefined ? jsxParts(e) : [...jsxParts(e), e.tagDisplay];
    case "destructure": {
      const out: Expr[] = [e.source];
      patternParts(e.pattern, out);
      return out;
    }
    case "class":
      return classParts(e);
    case "ident":
    case "lit":
    case "regex":
    case "this":
    case "argumentsObject":
    case "func":
      return [];
  }
  // Unreachable for a well-typed tree; a hand-built unit-test node of an
  // unknown kind has no children here, as in every walker's old `default`.
  return [];
}

/** One-level rebuild of exactly the children `exprChildren` lists, through
 *  `f` (which recurses itself if it wants to); identity kept when nothing
 *  changed. A `destructure`'s pattern targets are write positions and are
 *  never rebuilt here (a read-replacing caller must not substitute them);
 *  rename them with `mapPattern`. */
export function mapExprChildren(e: Expr, f: (e: Expr) => Expr): Expr {
  const all = (xs: readonly Expr[]): readonly Expr[] => {
    const ys = xs.map(f);
    return ys.every((y, i) => y === xs[i]) ? xs : ys;
  };
  switch (e.k) {
    case "member":
    case "optmember": {
      const obj = f(e.obj), prop = f(e.prop);
      return obj === e.obj && prop === e.prop ? e : { ...e, obj, prop };
    }
    case "call":
    case "optcall":
    case "new": {
      const callee = f(e.callee), args = all(e.args);
      return callee === e.callee && args === e.args ? e : { ...e, callee, args };
    }
    case "bin":
    case "logical": {
      const left = f(e.left), right = f(e.right);
      return left === e.left && right === e.right ? e : { ...e, left, right };
    }
    case "unary":
    case "spread":
    case "await": {
      const arg = f(e.arg);
      return arg === e.arg ? e : { ...e, arg };
    }
    case "yield": {
      const arg = e.arg === null ? null : f(e.arg);
      return arg === e.arg ? e : { ...e, arg };
    }
    case "assign": {
      const target = f(e.target), value = f(e.value);
      return target === e.target && value === e.value ? e : { ...e, target, value };
    }
    case "cond": {
      const test = f(e.test), then = f(e.then), els = f(e.else);
      return test === e.test && then === e.then && els === e.else ? e : { ...e, test, then, else: els };
    }
    case "array": {
      const elements = all(e.elements);
      return elements === e.elements ? e : { ...e, elements };
    }
    case "object": {
      let changed = false;
      const props = e.props.map((p) => {
        if ("k" in p) {
          const arg = f(p.arg);
          if (arg === p.arg) return p;
          changed = true;
          return { ...p, arg };
        }
        const keyExpr = p.keyExpr === undefined ? undefined : f(p.keyExpr);
        const value = f(p.value);
        if (keyExpr === p.keyExpr && value === p.value) return p;
        changed = true;
        return { ...p, value, ...(keyExpr === undefined ? {} : { keyExpr }) };
      });
      return changed ? { ...e, props } : e;
    }
    case "seq":
    case "template": {
      const exprs = all(e.exprs);
      return exprs === e.exprs ? e : { ...e, exprs };
    }
    case "tagged": {
      const tag = f(e.tag), quasi = f(e.quasi);
      return tag === e.tag && quasi === e.quasi ? e : { ...e, tag, quasi };
    }
    case "jsx": {
      let changed = false;
      const sub = (x: Expr): Expr => {
        const y = f(x);
        if (y !== x) changed = true;
        return y;
      };
      const fct = e.factory;
      const factory: JsxFactory = fct.runtime === "automatic" ? { ...fct, callee: sub(fct.callee), key: fct.key === null ? null : sub(fct.key), rest: fct.rest.map(sub) } : { ...fct, callee: sub(fct.callee), nullProps: fct.nullProps === null ? null : sub(fct.nullProps) };
      const tag = sub(e.tag);
      const attrs = e.attrs.map((a) => ("spread" in a ? { spread: sub(a.spread) } : { name: a.name, value: a.value === null ? null : sub(a.value) }));
      const children = e.children.map((c) => (c.k === "expr" ? { k: "expr" as const, expr: sub(c.expr) } : { k: "text" as const, lit: sub(c.lit) }));
      const tagDisplay = e.tagDisplay === undefined ? undefined : sub(e.tagDisplay);
      return changed ? { ...e, tag, ...(tagDisplay === undefined ? {} : { tagDisplay }), attrs, children, factory } : e;
    }
    case "destructure": {
      const source = f(e.source);
      const pattern = mapPatternInits(e.pattern, f);
      return source === e.source && pattern === e.pattern ? e : { ...e, source, pattern };
    }
    case "class": {
      const superClass = e.superClass === null ? null : f(e.superClass);
      let changed = superClass !== e.superClass;
      const members = e.members.map((m) => {
        const key = m.computed ? f(m.key) : m.key;
        const value = m.kind === "field" && m.value !== null ? f(m.value) : m.value;
        if (key === m.key && value === m.value) return m;
        changed = true;
        return { ...m, key, value };
      });
      return changed ? { ...e, superClass, members } : e;
    }
    case "ident":
    case "lit":
    case "regex":
    case "this":
    case "argumentsObject":
    case "func":
      return e;
  }
  return e; // unknown kind (hand-built test node): unchanged, see exprChildren
}

function mapPatternInits(p: Pattern, f: (e: Expr) => Expr): Pattern {
  const el = (x: PatternElement): PatternElement => {
    if (x.k === "hole") return x;
    const target = mapPatternInits(x.target, f);
    if (x.k === "prest") return target === x.target ? x : { ...x, target };
    const init = x.init === undefined ? undefined : f(x.init);
    if (target === x.target && init === x.init) return x;
    return init === undefined ? { k: "pel", target } : { k: "pel", target, init };
  };
  if (p.k === "pid") return p;
  if (p.k === "parr") {
    const elements = p.elements.map(el);
    return elements.every((x, i) => x === p.elements[i]) ? p : { ...p, elements };
  }
  const props = p.props.map((prop) => {
    const value = el(prop.value);
    return value === prop.value ? prop : { ...prop, value };
  });
  return props.every((x, i) => x === p.props[i]) ? p : { ...p, props };
}
/** F16 (docs/specs/passes/16-destructure.md §3): read-only recursion into a
 *  pattern's own expressions. A `pid` leaf is reported to `onExpr` as a
 *  synthetic `{k:"ident"}` node (never a real tree node, never recursed into
 *  further) — the trick that lets every existing `ident`-keyed consumer of
 *  `walk`'s visitor (`freeNames`'s "count it as used", a rename callback)
 *  see a pattern's assignment targets for free, with no second
 *  implementation: `freeNames` counts a `pid` name as used-not-bound exactly
 *  because it is never added to that walk's `bound` set (it is a write
 *  target, not a binding — F16 §3). */
export function walkPattern(p: Pattern, onExpr: (e: Expr) => void): void {
  switch (p.k) {
    case "pid":
      onExpr({ k: "ident", name: p.name });
      return;
    case "parr":
      for (const el of p.elements) walkPatternElement(el, onExpr);
      return;
    case "pobj":
      for (const prop of p.props) walkPatternElement(prop.value, onExpr);
      return;
  }
}

function walkPatternElement(el: PatternElement, onExpr: (e: Expr) => void): void {
  if (el.k === "hole") return;
  walkPattern(el.target, onExpr);
  if (el.k === "pel" && el.init !== undefined) onExpr(el.init);
}

/** F16: rebuild a pattern through `fx`, the same rebuilding contract
 *  `mapExpr` uses. A `pid` name is renamed by round-tripping it through a
 *  synthetic `{k:"ident"}` node — so a rename callback written against plain
 *  `ident` nodes (`var-naming`'s own `renameExpr`, spec 16 §3's "one shared
 *  walk, not a second implementation") renames pattern targets with zero
 *  pattern-specific code of its own. */
export function mapPattern(p: Pattern, fx: (e: Expr) => Expr): Pattern {
  switch (p.k) {
    case "pid": {
      const renamed = fx({ k: "ident", name: p.name });
      return renamed.k === "ident" && renamed.name !== p.name ? { ...p, name: renamed.name } : p;
    }
    case "parr": {
      const elements = p.elements.map((el) => mapPatternElement(el, fx));
      return elements.every((el, i) => el === p.elements[i]) ? p : { ...p, elements };
    }
    case "pobj": {
      const props = p.props.map((prop) => {
        const value = mapPatternElement(prop.value, fx);
        return value === prop.value ? prop : { ...prop, value };
      });
      return props.every((pr, i) => pr === p.props[i]) ? p : { ...p, props };
    }
  }
}

function mapPatternElement(el: PatternElement, fx: (e: Expr) => Expr): PatternElement {
  if (el.k === "hole") return el;
  const target = mapPattern(el.target, fx);
  if (el.k === "prest") return target === el.target ? el : { ...el, target };
  const init = el.init === undefined ? undefined : mapExpr(el.init, fx);
  if (target === el.target && init === el.init) return el;
  return init === undefined ? { k: "pel", target } : { k: "pel", target, init };
}

// ---------------------------------------------------------------------------
// Visitor / rebuilding maps over Stmt / Expr.
// ---------------------------------------------------------------------------

export interface Visitor {
  readonly stmt?: (s: Stmt) => void;
  readonly expr?: (e: Expr) => void;
  /** Called after a function scope's whole subtree (a `func` expression or
   *  statement's params and body, an `iife`'s body) has been walked, with the
   *  node `stmt`/`expr` was called with on entry, so a consumer can keep a
   *  scope stack (fn-naming's scope-exact hygiene). */
  readonly leave?: (node: Stmt | Expr) => void;
}

/** Read-only pre-order traversal of every statement and expression reachable
 *  from `stmts`, *including* nested `func` bodies (unlike `stmtLists`, which
 *  stops at a function boundary because that body is a separate site). */
export function walk(stmts: readonly Stmt[], visit: Visitor): void {
  const walkExpr = (e: Expr): void => {
    visit.expr?.(e);
    switch (e.k) {
      case "member":
      case "optmember": // F18
        walkExpr(e.obj);
        walkExpr(e.prop);
        return;
      case "call":
      case "optcall": // F18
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
        e.props.forEach((p) => propParts(p).forEach(walkExpr));
        return;
      case "spread": // F17
        walkExpr(e.arg);
        return;
      case "await": // F25-1
        walkExpr(e.arg);
        return;
      case "yield": // F25-1 (`yield` with no argument has none to walk)
        if (e.arg !== null) walkExpr(e.arg);
        return;
      case "seq":
        e.exprs.forEach(walkExpr);
        return;
      case "template": // F14
        e.exprs.forEach(walkExpr);
        return;
      case "tagged": // F14
        walkExpr(e.tag);
        walkExpr(e.quasi);
        return;
      case "jsx": // D20
        jsxParts(e).forEach(walkExpr);
        // The printer shows `tagDisplay` in place of the tag (jsx-recover):
        // its names are read by the printed program (walkaudit-1130).
        if (e.tagDisplay !== undefined) walkExpr(e.tagDisplay);
        return;
      case "destructure": // F16
        walkExpr(e.source);
        walkPattern(e.pattern, walkExpr);
        return;
      case "class": // F24-1
        classParts(e).forEach(walkExpr);
        // A method/accessor value is walked as the `func` expression it is, so
        // every consumer's own binding rules (`freeNames`'s parameter scope)
        // apply to it unchanged.
        for (const m of e.members) if (m.value !== null && m.kind !== "field") walkExpr(m.value);
        return;
      case "func":
        for (const param of e.params) if (param.init !== undefined) walkExpr(param.init);
        walkStmts(e.body);
        visit.leave?.(e);
        return;
      default:
        return; // ident, lit, this, argumentsObject
    }
  };
  const walkStmts = (list: readonly Stmt[]): void => {
    for (const s of list) {
      visit.stmt?.(s);
      if (s.k === "func") {
        // A nested function is outside the statement shape (a different
        // site); `walk` crosses into it on purpose.
        for (const param of s.params) if (param.init !== undefined) walkExpr(param.init);
        walkStmts(s.body);
        visit.leave?.(s);
        continue;
      }
      // Hand-written switch (main's body): V8 inlines it where the table's
      // megamorphic `eachPart` dispatch cannot. Its visit order is locked to
      // the table by tests/gate/passes/stmt-shape-conformance.test.ts.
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
          if (s.finalizer !== undefined) walkStmts(s.finalizer); // spec 30
          break;
        case "switch":
          walkExpr(s.disc);
          for (const c of s.cases) {
            if (c.test !== null) walkExpr(c.test);
            walkStmts(c.body);
          }
          break;
        case "classdecl": // F24-1
          walkExpr(s.value);
          break;
        case "iife":
          walkStmts(s.body);
          visit.leave?.(s);
          break;
        case "decl":
        case "break":
        case "continue":
        case "directive":
        case "comment":
        case "raw":
          break;
        default:
          assertNever(s);
      }
    }
  };
  walkStmts(stmts);
}

/** F15: rebuild every `param.init` through `fx`, keeping a `Param` object
 *  identity-stable (and the whole array's) when nothing under it changed. */
function mapParams(params: readonly Param[], fx: (e: Expr) => Expr): readonly Param[] {
  let changed = false;
  const out = params.map((param) => {
    if (param.init === undefined) return param;
    const init = mapExpr(param.init, fx);
    if (init === param.init) return param;
    changed = true;
    return { ...param, init };
  });
  return changed ? out : params;
}

/** Post-order rebuild of every `Expr` reachable from `e` (including nested
 *  `func` bodies), then `fx` on `e` itself. Only wraps a node in a new object
 *  when a child actually changed, so an untouched subtree keeps its identity. */
export function mapExpr(e: Expr, fx: (e: Expr) => Expr): Expr {
  let rebuilt: Expr;
  switch (e.k) {
    case "member":
    case "optmember": { // F18
      const obj = mapExpr(e.obj, fx);
      const prop = mapExpr(e.prop, fx);
      rebuilt = obj === e.obj && prop === e.prop ? e : { ...e, obj, prop };
      break;
    }
    case "call":
    case "optcall": // F18
    case "new": {
      const callee = mapExpr(e.callee, fx);
      const args = e.args.map((a) => mapExpr(a, fx));
      rebuilt = callee === e.callee && args.every((a, i) => a === e.args[i]) ? e : { ...e, callee, args };
      break;
    }
    case "bin":
    case "logical": {
      const left = mapExpr(e.left, fx);
      const right = mapExpr(e.right, fx);
      rebuilt = left === e.left && right === e.right ? e : { ...e, left, right };
      break;
    }
    case "unary": {
      const arg = mapExpr(e.arg, fx);
      rebuilt = arg === e.arg ? e : { ...e, arg };
      break;
    }
    case "assign": {
      const target = mapExpr(e.target, fx);
      const value = mapExpr(e.value, fx);
      rebuilt = target === e.target && value === e.value ? e : { ...e, target, value };
      break;
    }
    case "cond": {
      const test = mapExpr(e.test, fx);
      const then = mapExpr(e.then, fx);
      const els = mapExpr(e.else, fx);
      rebuilt = test === e.test && then === e.then && els === e.else ? e : { ...e, test, then, else: els };
      break;
    }
    case "array": {
      const elements = e.elements.map((x) => mapExpr(x, fx));
      rebuilt = elements.every((x, i) => x === e.elements[i]) ? e : { ...e, elements };
      break;
    }
    case "object": {
      let changed = false;
      const props = e.props.map((p) => {
        if ("k" in p) {
          const arg = mapExpr(p.arg, fx);
          if (arg !== p.arg) changed = true;
          return arg === p.arg ? p : { ...p, arg };
        }
        const keyExpr = p.keyExpr === undefined ? undefined : mapExpr(p.keyExpr, fx);
        const value = mapExpr(p.value, fx);
        if (value !== p.value || keyExpr !== p.keyExpr) changed = true;
        return value === p.value && keyExpr === p.keyExpr ? p : { ...p, value, ...(keyExpr === undefined ? {} : { keyExpr }) };
      });
      rebuilt = changed ? { ...e, props } : e;
      break;
    }
    case "spread": { // F17
      const arg = mapExpr(e.arg, fx);
      rebuilt = arg === e.arg ? e : { ...e, arg };
      break;
    }
    case "seq": {
      const exprs = e.exprs.map((x) => mapExpr(x, fx));
      rebuilt = exprs.every((x, i) => x === e.exprs[i]) ? e : { ...e, exprs };
      break;
    }
    case "template": {
      // F14
      const exprs = e.exprs.map((x) => mapExpr(x, fx));
      rebuilt = exprs.every((x, i) => x === e.exprs[i]) ? e : { ...e, exprs };
      break;
    }
    case "tagged": {
      // F14
      const tag = mapExpr(e.tag, fx);
      const quasi = mapExpr(e.quasi, fx);
      rebuilt = tag === e.tag && quasi === e.quasi ? e : { ...e, tag, quasi };
      break;
    }
    case "jsx": {
      // D20: rebuild every sub-expression (tag, attrs, children, factory).
      let changed = false;
      const sub = (x: Expr): Expr => {
        const y = mapExpr(x, fx);
        if (y !== x) changed = true;
        return y;
      };
      const tag = sub(e.tag);
      const tagDisplay = e.tagDisplay === undefined ? undefined : sub(e.tagDisplay);
      const attrs = e.attrs.map((a) => ("spread" in a ? { spread: sub(a.spread) } : { name: a.name, value: a.value === null ? null : sub(a.value) }));
      const children = e.children.map((c) => (c.k === "expr" ? { k: "expr" as const, expr: sub(c.expr) } : { k: "text" as const, lit: sub(c.lit) }));
      const f = e.factory;
      const factory: JsxFactory = f.runtime === "automatic" ? { ...f, callee: sub(f.callee), key: f.key === null ? null : sub(f.key), rest: f.rest.map(sub) } : { ...f, callee: sub(f.callee), nullProps: f.nullProps === null ? null : sub(f.nullProps) };
      rebuilt = changed ? { ...e, tag, ...(tagDisplay === undefined ? {} : { tagDisplay }), attrs, children, factory } : e;
      break;
    }
    case "destructure": {
      // F16
      const source = mapExpr(e.source, fx);
      const pattern = mapPattern(e.pattern, fx);
      rebuilt = source === e.source && pattern === e.pattern ? e : { ...e, source, pattern };
      break;
    }
    case "class": { // F24-1
      const superClass = e.superClass === null ? null : mapExpr(e.superClass, fx);
      let changed = superClass !== e.superClass;
      const members = e.members.map((m) => {
        const key = mapExpr(m.key, fx);
        const value = m.value === null ? null : mapExpr(m.value, fx);
        if (key === m.key && value === m.value) return m;
        changed = true;
        return { ...m, key, value };
      });
      rebuilt = changed ? { ...e, superClass, members } : e;
      break;
    }
    case "func": {
      const params = mapParams(e.params, fx);
      const body = mapStmts(e.body, (s) => s, fx);
      rebuilt = params === e.params && body === e.body ? e : { ...e, params, body };
      break;
    }
    case "await": { // F25-1
      const arg = mapExpr(e.arg, fx);
      rebuilt = arg === e.arg ? e : { ...e, arg };
      break;
    }
    case "yield": { // F25-1
      const arg = e.arg === null ? null : mapExpr(e.arg, fx);
      rebuilt = arg === e.arg ? e : { ...e, arg };
      break;
    }
    default:
      rebuilt = e; // ident, lit, this, argumentsObject
  }
  return fx(rebuilt);
}

/** Post-order rebuild of `list`: every `Expr` through `fx`, then every `Stmt`
 *  (including its own rebuilt children) through `fs`. `fx` defaults to the
 *  identity so a rung that only rewrites statements can omit it. */
export function mapStmts(list: readonly Stmt[], fs: (s: Stmt) => Stmt, fx: (e: Expr) => Expr = (e) => e): readonly Stmt[] {
  const out = list.map((s) => fs(mapStmtChildren(s, fs, fx)));
  return out.every((s, i) => s === list[i]) ? list : out;
}

function mapStmtChildren(s: Stmt, fs: (s: Stmt) => Stmt, fx: (e: Expr) => Expr): Stmt {
  if (s.k === "func") {
    const params = mapParams(s.params, fx);
    const body = mapStmts(s.body, fs, fx);
    return params === s.params && body === s.body ? s : { ...s, params, body };
  }
  // Hand-written switch (main's body), locked to the table's `mapParts` by
  // tests/gate/passes/stmt-shape-conformance.test.ts.
  switch (s.k) {
    case "expr": {
      const expr = mapExpr(s.expr, fx);
      return expr === s.expr ? s : { ...s, expr };
    }
    case "init": {
      const value = mapExpr(s.value, fx);
      return value === s.value ? s : { ...s, value };
    }
    case "if": {
      const test = mapExpr(s.test, fx);
      const then = mapStmts(s.then, fs, fx);
      const els = mapStmts(s.else, fs, fx);
      return test === s.test && then === s.then && els === s.else ? s : { ...s, test, then, else: els };
    }
    case "while": {
      const test = s.test !== undefined ? mapExpr(s.test, fx) : undefined;
      const body = mapStmts(s.body, fs, fx);
      return test === s.test && body === s.body ? s : { ...s, ...(test !== undefined ? { test } : {}), body };
    }
    case "do-while": {
      const test = mapExpr(s.test, fx);
      const body = mapStmts(s.body, fs, fx);
      return test === s.test && body === s.body ? s : { ...s, test, body };
    }
    case "for": {
      const init = s.init === null ? null : mapExpr(s.init, fx);
      const test = mapExpr(s.test, fx);
      const update = s.update === null ? null : mapExpr(s.update, fx);
      const body = mapStmts(s.body, fs, fx);
      return init === s.init && test === s.test && update === s.update && body === s.body ? s : { ...s, init, test, update, body };
    }
    case "for-in":
    case "for-of": {
      const left = mapExpr(s.left, fx);
      const right = mapExpr(s.right, fx);
      const body = mapStmts(s.body, fs, fx);
      return left === s.left && right === s.right && body === s.body ? s : { ...s, left, right, body };
    }
    case "labeled": {
      const body = mapStmts(s.body, fs, fx);
      return body === s.body ? s : { ...s, body };
    }
    case "return": {
      const arg = s.arg === null ? null : mapExpr(s.arg, fx);
      return arg === s.arg ? s : { ...s, arg };
    }
    case "throw": {
      const arg = mapExpr(s.arg, fx);
      return arg === s.arg ? s : { ...s, arg };
    }
    case "try": {
      const block = mapStmts(s.block, fs, fx);
      const handler = mapStmts(s.handler, fs, fx);
      const finalizer = s.finalizer === undefined ? undefined : mapStmts(s.finalizer, fs, fx); // spec 30
      return block === s.block && handler === s.handler && finalizer === s.finalizer ? s : { ...s, block, handler, ...(finalizer === undefined ? {} : { finalizer }) };
    }
    case "switch": {
      const disc = mapExpr(s.disc, fx);
      let changed = disc !== s.disc;
      const cases = s.cases.map((c) => {
        const test = c.test === null ? null : mapExpr(c.test, fx);
        const body = mapStmts(c.body, fs, fx);
        if (test !== c.test || body !== c.body) changed = true;
        return test === c.test && body === c.body ? c : { ...c, test, body };
      });
      return changed ? { ...s, disc, cases } : s;
    }
    case "classdecl": { // F24-1
      const value = mapExpr(s.value, fx);
      return value === s.value ? s : { ...s, value };
    }
    case "iife": {
      const body = mapStmts(s.body, fs, fx);
      return body === s.body ? s : { ...s, body };
    }
    case "decl":
    case "break":
    case "continue":
    case "directive":
    case "comment":
    case "raw":
      return s;
    default:
      return assertNever(s);
  }
}

// ---------------------------------------------------------------------------
// F1 — site enumeration and splice.
// ---------------------------------------------------------------------------

/**
 * Every statement list reachable from `body`, innermost first (post-order),
 * skipping any `k:"func"` statement's or `func` expression's body: both are
 * a separate site, already processed under their own context (`emitOne`
 * recurses child-first). Lists compare by object identity, so the driver's
 * `refused` set works exactly as in stage A.
 */
export function stmtLists(body: readonly Stmt[], opts?: { readonly sameFrame?: boolean }): readonly (readonly Stmt[])[] {
  const out: (readonly Stmt[])[] = [];
  const intoSameFrame = opts?.sameFrame === true;
  const visit = (list: readonly Stmt[]): void => {
    for (const s of list) {
      switch (s.k) {
        case "return": {
          // `opts.sameFrame` (Pass.sameFrame): the generator/async resume
          // closure is this frame's own body, re-entered per resume.
          const resume = intoSameFrame ? sameFrameBody(s) : null;
          if (resume !== null) visit(resume);
          break;
        }
        default:
          for (const l of childLists(s)) visit(l); // "func": a separate site (stmt-shape frame rule)
          break;
      }
    }
    out.push(list);
  };
  visit(body);
  return out;
}

/**
 * The registers an exception edge out of `list` can carry to a read: the
 * union, over every `try` (same frame) whose `block` encloses `list`, of the
 * registers its `handler` or `finalizer` reads before redefining, plus the `finalizer` reads of
 * every `try` whose `handler` encloses it. A write to one of these inside
 * `list` is live on the exceptional path even when the normal path redefines
 * it first, so a local dead-store proof must not delete it (pcclean-1130,
 * fixture 610 `plain`). Empty when `list` is `fnBody` itself or is not
 * reachable from it. One walk per `fnBody` object (the driver's per-iteration
 * snapshot), memoised.
 */
export function exceptionLiveRegisters(fnBody: readonly Stmt[], list: readonly Stmt[]): ReadonlySet<string> {
  if (list === fnBody) return NO_REGS;
  let m = exceptionLiveMemo.get(fnBody);
  if (m === undefined) {
    const out = new Map<readonly Stmt[], ReadonlySet<string>>();
    // Live-in of a handler/finalizer: a register read anywhere before a
    // top-level plain store has (definitely) redefined it. Writes nested in
    // control flow never count as a def, so this only over-approximates.
    const readsOf = (stmts: readonly Stmt[]): Set<string> => {
      const r = new Set<string>();
      const defined = new Set<string>();
      const note = (part: readonly Stmt[]): void => {
        for (const [name, u] of registerUses(part)) if (u.reads > 0 && !defined.has(name)) r.add(name);
      };
      for (const s of stmts) {
        if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") {
          note([{ k: "expr", expr: s.expr.value }]);
          defined.add(s.expr.target.name);
        } else note([s]);
      }
      return r;
    };
    const handlerLiveIn = (t: Extract<Stmt, { k: "try" }>): Set<string> => {
      const handler = t.handler;
      const r = readsOf(handler);
      if (t.hasCatch === false || handlerEndsAbruptly(handler)) return r;
      // Only a store no earlier handler statement can `break`/`continue`
      // past kills for the continuation (liveness-review-1213, fixture 980:
      // `catch { if (c) break L; r = 0; }` reaches after `L` without it).
      const defined = new Set<string>();
      for (const h of handler) {
        if (h.k === "expr" && h.expr.k === "assign" && h.expr.target.k === "ident") defined.add(h.expr.target.name);
        else if (leavesEarly(h)) break;
      }
      for (const [name, u] of registerUses(continuationAfter(fnBody, handler))) if (u.reads > 0 && !defined.has(name)) r.add(name);
      return r;
    };
    const union = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> => (b.size === 0 ? a : a.size === 0 ? b : new Set([...a, ...b]));
    const visit = (l: readonly Stmt[], live: ReadonlySet<string>): void => {
      if (live.size > 0) out.set(l, live);
      for (const s of l) {
        switch (s.k) {
          case "return": {
            const resume = sameFrameBody(s);
            if (resume !== null) visit(resume, live);
            break;
          }
          case "if":
            visit(s.then, live);
            visit(s.else, live);
            break;
          case "while":
          case "do-while":
          case "for":
          case "for-in":
          case "for-of":
          case "labeled":
          case "iife":
            visit(s.body, live);
            break;
          case "try": {
            const fin = readsOf(s.finalizer ?? []);
            // A handler that can finish normally (or `continue`/`break` out,
            // e.g. a state-machine `catch` that sets `__state` and re-enters
            // the dispatch loop) hands the exception path to whatever runs
            // after it, so those reads are live into the block too
            // (fuzz2-1130, fixture 690).
            visit(s.block, union(live, union(handlerLiveIn(s), fin)));
            visit(s.handler, union(live, fin));
            visit(s.finalizer ?? [], live);
            break;
          }
          case "switch":
            for (const c of s.cases) visit(c.body, live);
            break;
          default:
            break;
        }
      }
    };
    visit(fnBody, NO_REGS);
    m = out;
    exceptionLiveMemo.set(fnBody, m);
  }
  return m.get(list) ?? NO_REGS;
}
/** Last top-level statement of `handler` leaves the frame (return/throw) and
 *  no statement in it can `break`/`continue` out first (liveness-review-1213:
 *  `catch { if (c) continue L; throw e; }` still reaches the continuation). */
export function handlerEndsAbruptly(handler: readonly Stmt[]): boolean {
  const last = handler[handler.length - 1];
  return last !== undefined && ((last.k === "return" && sameFrameBody(last) === null) || last.k === "throw") && !handler.some(leavesEarly);
}
const NO_REGS: ReadonlySet<string> = new Set();
const exceptionLiveMemo = new WeakMap<readonly Stmt[], Map<readonly Stmt[], ReadonlySet<string>>>();

/**
 * What can run, in the same frame, after `list` finishes normally: the
 * statements after it in each enclosing list up to `fnBody`, where an
 * enclosing loop contributes the whole loop statement (the next iteration
 * re-enters its body at the top), a `try` block or handler first runs the
 * `finalizer`, a `switch` case falls through into the later cases' bodies, and
 * a `sameFrame` resume closure (`sameFrameBody`) is re-entered at its top.
 * A list's own `list.slice(i)` is NOT the rest of the function when `list` is
 * nested -- in particular the body of an emitter-reconstructed IIFE
 * (`src/emit/iife-reconstruct.ts`, spec 27) shares the enclosing function's
 * registers, so a register written inside it can be read after the
 * `(function () { ... })();` statement (sweep finding #37634, fn#7952 of the
 * react-navigation example: `return r3` after the IIFE). A "dead after the
 * run" proof over a nested list must scan `[...list.slice(end), ...continuationAfter(fnBody, list)]`.
 * Empty for `fnBody` itself and for a list not reachable from it (e.g. a
 * `slice` copy). Exceptional edges are `exceptionLiveRegisters`' job.
 * Memoised per `fnBody` object; each list's continuation is built on first use.
 */
export function continuationAfter(fnBody: readonly Stmt[], list: readonly Stmt[]): readonly Stmt[] {
  if (list === fnBody) return NO_STMTS;
  let m = continuationMemo.get(fnBody);
  if (m === undefined) {
    const lazy = new Map<readonly Stmt[], { value?: readonly Stmt[]; readonly make: () => readonly Stmt[] }>();
    const visit = (l: readonly Stmt[], cont: () => readonly Stmt[]): void => {
      l.forEach((s, i) => {
        let restMemo: readonly Stmt[] | undefined;
        const rest = (): readonly Stmt[] => (restMemo ??= [...l.slice(i + 1), ...cont()]);
        const child = (c: readonly Stmt[], make: () => readonly Stmt[]): void => {
          if (!lazy.has(c)) lazy.set(c, { make });
          visit(c, make);
        };
        switch (s.k) {
          case "return": {
            const resume = sameFrameBody(s);
            if (resume !== null) child(resume, () => resume);
            break;
          }
          case "if":
            child(s.then, rest);
            child(s.else, rest);
            break;
          case "while":
          case "do-while":
          case "for":
          case "for-in":
          case "for-of":
            child(s.body, () => [s, ...rest()]);
            break;
          case "labeled":
          case "iife":
            child(s.body, rest);
            break;
          case "try": {
            const fin = s.finalizer ?? [];
            child(s.block, () => [...fin, ...rest()]);
            child(s.handler, () => [...fin, ...rest()]);
            child(fin, rest);
            break;
          }
          case "switch":
            s.cases.forEach((c, k) => child(c.body, () => [...s.cases.slice(k + 1).flatMap((d) => d.body), ...rest()]));
            break;
          default:
            break; // "func": another frame
        }
      });
    };
    visit(fnBody, () => NO_STMTS);
    m = lazy;
    continuationMemo.set(fnBody, m);
  }
  const e = m.get(list);
  if (e === undefined) return NO_STMTS;
  return (e.value ??= e.make());
}
const NO_STMTS: readonly Stmt[] = [];
const continuationMemo = new WeakMap<readonly Stmt[], Map<readonly Stmt[], { value?: readonly Stmt[]; readonly make: () => readonly Stmt[] }>>();

/** The body of the `sameFrame` resume closure when `s` is the emitter's
 *  `return function (__sent, __isReturn, __isThrow) { ... }` (v84/94/96
 *  generator and async lowering, `src/emit/function.ts`), else `null`. That
 *  closure is not a second Hermes function: it shares this frame's registers
 *  and is re-entered at its top on every resume. */
export function sameFrameBody(s: Stmt): readonly Stmt[] | null {
  return s.k === "return" && s.arg !== null && s.arg.k === "func" && s.arg.sameFrame === true ? s.arg.body : null;
}

/** The `sameFrame` resume-closure body (see `sameFrameBody`) among
 *  `fnBody`'s top-level statements that contains `target` (by identity, at
 *  any depth short of a nested `func`), or `null`. */
export function enclosingResumeBody(fnBody: readonly Stmt[], target: readonly Stmt[]): readonly Stmt[] | null {
  for (const s of fnBody) {
    const resume = sameFrameBody(s);
    if (resume !== null && stmtLists(resume, { sameFrame: true }).includes(target)) return resume;
  }
  return null;
}

/** How many occurrences of `target` the `spliceList` calls since the last
 *  reset replaced (`applyAstPasses` resets it before each splice). P-1 F1's
 *  nested carry is exact only when it is exactly one: one window edit of the
 *  whole same-frame tree. */
let spliceHits = 0;

/** Replace `target` (by identity) with `repl`, rebuilding only the spine —
 *  mirrors `driver.ts`'s `splice`, at list granularity. Never descends into a
 *  `func` body: that is a different site's tree. */
export function spliceList(root: readonly Stmt[], target: readonly Stmt[], repl: readonly Stmt[]): readonly Stmt[] {
  if (root === target) {
    spliceHits++;
    return repl;
  }
  let changed = false;
  const next = root.map((s) => {
    const r = spliceInStmt(s, target, repl);
    if (r !== s) changed = true;
    return r;
  });
  return changed ? next : root;
}

function spliceInStmt(s: Stmt, target: readonly Stmt[], repl: readonly Stmt[]): Stmt {
  switch (s.k) {
    case "return": {
      // A `sameFrame` resume closure is this frame's own body (`sameFrameBody`).
      const resume = sameFrameBody(s);
      if (resume === null || s.arg === null || s.arg.k !== "func") return s;
      const body = spliceList(resume, target, repl);
      return body === resume ? s : { ...s, arg: { ...s.arg, body } };
    }
    default:
      return mapChildLists(s, (l) => spliceList(l, target, repl)); // never a `func` body (stmt-shape frame rule)
  }
}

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
// Uses of one register/name.
// ---------------------------------------------------------------------------

export interface IdentUses {
  readonly reads: number;
  readonly writes: number;
  readonly nested: number;
}

/** How `name` is used in `stmts`: read, written (the target of an `assign`,
 *  or an `init` declaring it), or reached only through a nested closure —
 *  see `IdentUses.nested` for the function-scope boundary this resolves
 *  register names against. */
export function identUses(stmts: readonly Stmt[], name: string): IdentUses {
  return identUsesMany(stmts, [name]).get(name) ?? { reads: 0, writes: 0, nested: 0 };
}

/**
 * `identUses` for many names in **one** traversal — the same counts, the same
 * function-scope boundary per name (a register name is never followed into a
 * nested `func`; any other name is, and counts there as `nested`). The
 * result has an entry for every name in `names`, zero-filled when absent.
 *
 * Exists because a rung that needs a count for every `_fnN` in a function
 * body (`fn-naming`) would otherwise walk the whole body once per name —
 * on a large bundle's global function that is hundreds of full walks of a
 * multi-megabyte tree per match, which is what made the M5 pipeline ~250x
 * slower than the baseline. `identUses` itself is
 * the single-name wrapper, so the two can never disagree.
 */
export function identUsesMany(stmts: readonly Stmt[], names: Iterable<string>): Map<string, IdentUses> {
  const wanted = new Set(names);
  // Nested `func` bodies are only worth entering when some wanted name is
  // followed in there (see `IdentUses.nested`): registers are a separate
  // frame, every other name is the same binding.
  let followNested = false;
  for (const n of wanted) if (!isRegisterName(n)) followNested = true;
  // When every wanted name is a register name, this query is a *restriction*
  // of `registerUses`: `countUses`'s traversal does not depend on `wanted`
  // at all (the predicate only gates `bump`), and both calls pass
  // `followNested = false`, so counting "these registers" and counting
  // "every register" visit exactly the same nodes and agree name for name.
  // Taking the restriction instead means the walk is paid once per list
  // identity (and carried across `expr-rebuild`'s splices by
  // `noteRegisterUsesSplice`) rather than once per caller per generation --
  // the term left at the top of the profile by part 6
  // (`a removed report`), whose callers are
  // `var-naming`/`fn-naming`'s per-site checkers and every single-name
  // `identUses` on a register.
  if (!followNested && wanted.size > 0) {
    const all = registerUses(stmts);
    const restricted = new Map<string, IdentUses>();
    // Key order is NOT guaranteed to match a cold walk: `all` may be a
    // carried map (`noteRegisterUsesSplice`, `carryFnBodyFacts`), which keeps
    // a surviving name where it first appeared before the edit and appends
    // new names at the end. Same entries, possibly different order. No
    // consumer reads this map in order; a future one must not either.
    for (const [name, u] of all) if (wanted.has(name)) restricted.set(name, u);
    for (const n of wanted) if (!restricted.has(n)) restricted.set(n, { reads: 0, writes: 0, nested: 0 });
    return restricted;
  }
  const counts = countUses(stmts, (n) => wanted.has(n), followNested);
  for (const n of wanted) if (!counts.has(n)) counts.set(n, { reads: 0, writes: 0, nested: 0 });
  return counts;
}

const registerUsesMemo = new WeakMap<readonly Stmt[], ReadonlyMap<string, IdentUses>>();

/**
 * `identUses` for **every** register name in `stmts` at once (`nested` is
 * always `0`: a register is never followed into a nested `func`), memoised
 * on the list's identity. A register absent from the map has no uses.
 *
 * Sound to memoise because stage-B lists are immutable: a rewrite builds a
 * new list (`spliceList`, every rung's `rewrite`) and never mutates one in
 * place, so a list object's counts can never go stale. This is what lets a
 * rung ask a whole-function question ("is `rX` written exactly once and
 * read exactly here?" — `expr-rebuild`'s D-b) once per driver iteration
 * instead of once per candidate: the driver hands every `match`/`check`
 * call of one iteration the same `ctx.fnBody` object, so all of them share
 * one walk.
 */
export function registerUses(stmts: readonly Stmt[]): ReadonlyMap<string, IdentUses> {
  let m = registerUsesMemo.get(stmts);
  if (m !== undefined) shadowCheckIfCarried(stmts, m);
  if (m === undefined) {
    _coldRegisterUsesProbe?.(stmts.length);
    m = foldStmtRegisterUses(stmts);
    registerUsesMemo.set(stmts, m);
  }
  return m;
}

/** Under `HBC2JS_PERF_SHADOW=1` (read at call time: tests set it at runtime),
 *  verify a carried memo entry against a cold walk the first time it is read,
 *  through either `registerUses` or `registerUsesIfMemoised`. */
function shadowCheckIfCarried(stmts: readonly Stmt[], m: ReadonlyMap<string, IdentUses>): void {
  if (carriedRegisterUses.has(stmts) && process.env.HBC2JS_PERF_SHADOW === "1") {
    carriedRegisterUses.delete(stmts); // verify each carried map once
    shadowCheckRegisterUses(stmts, m);
  }
}

/** Lists whose `registerUses` memo entry was derived by a splice carry
 *  (`noteRegisterUsesSplice`, `carryFnBodyFacts`) rather than walked; only
 *  read by the `HBC2JS_PERF_SHADOW=1` check. */
const carriedRegisterUses = new WeakSet<readonly Stmt[]>();

/** `HBC2JS_PERF_SHADOW=1` (design/p1-perf-plan.md section 1.3): recompute a
 *  carried map with a genuinely cold `countUses` walk (no per-statement memo)
 *  and throw `E_PASS_CRASH` on any difference. Compares entry by entry, not
 *  key order: a carry keeps a surviving name where it first appeared before
 *  the edit, and no consumer reads the map in order (`identUses`'s
 *  restriction reorders by `wanted` for the zero-filled names only). */
function shadowCheckRegisterUses(stmts: readonly Stmt[], carried: ReadonlyMap<string, IdentUses>): void {
  const fresh = countUses(stmts, isRegisterName, false);
  const bad = (name: string): never => {
    throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `HBC2JS_PERF_SHADOW: carried registerUses differs from a cold walk at ${name}: carried ${JSON.stringify(carried.get(name) ?? null)}, cold ${JSON.stringify(fresh.get(name) ?? null)}`, { section: "passes" });
  };
  for (const [name, c] of fresh) {
    const u = carried.get(name);
    if (u === undefined || u.reads !== c.reads || u.writes !== c.writes || u.nested !== c.nested) bad(name);
  }
  for (const name of carried.keys()) if (!fresh.has(name)) bad(name);
}

let _coldRegisterUsesProbe: ((length: number) => void) | undefined;
/** Test hook (P-1 F1's counted pin): called with the list length on every
 *  `registerUses` memo miss. `undefined` turns it off. */
export function _setColdRegisterUsesProbeForTests(probe: ((length: number) => void) | undefined): void {
  _coldRegisterUsesProbe = probe;
}

const stmtRegisterUsesMemo = new WeakMap<Stmt, ReadonlyMap<string, IdentUses>>();

/**
 * `registerUses([s])` for one statement, memoised on the **statement's** own
 * identity rather than a list's.
 *
 * A rewrite builds a new list out of the very same statement objects for
 * every position it did not touch (`spliceList`), so a statement's own
 * counts survive every generation of every list it is ever a member of,
 * where a list-keyed memo goes cold on each one. This is the same discipline
 * `expr-rebuild/stmt-index.ts`'s `stmtInterest` already uses, and it is what
 * makes a cold `registerUses` of a whole function body a fold of memo hits
 * (`O(statements + names)`) instead of a full tree walk.
 */
export function stmtRegisterUses(s: Stmt): ReadonlyMap<string, IdentUses> {
  let m = stmtRegisterUsesMemo.get(s);
  if (m === undefined) {
    m = countUses([s], isRegisterName, false);
    stmtRegisterUsesMemo.set(s, m);
  }
  return m;
}

/**
 * `registerUses` from scratch, as the componentwise sum of its statements'
 * own counts.
 *
 * Sound because `countUses` is a plain left-to-right accumulation with no
 * cross-statement state -- the same concatenativity `noteRegisterUsesSplice`
 * above relies on, applied one statement at a time -- and it reproduces a
 * cold walk key for key *and in the same key order*: a walk creates a name's
 * entry the first time it bumps it, which is the first statement that
 * mentions it, in list order.
 *
 * Never hands out a count object that a later fold could mutate: the first
 * statement to mention a name shares that statement's own (immutable) entry,
 * and every further contribution builds a fresh one.
 */
function foldStmtRegisterUses(stmts: readonly Stmt[]): ReadonlyMap<string, IdentUses> {
  if (stmts.length === 1) return stmtRegisterUses(stmts[0]!);
  const out = new Map<string, IdentUses>();
  for (const s of stmts) {
    for (const [name, u] of stmtRegisterUses(s)) {
      const c = out.get(name);
      if (c === undefined) out.set(name, u);
      else out.set(name, { reads: c.reads + u.reads, writes: c.writes + u.writes, nested: c.nested + u.nested });
    }
  }
  return out;
}

const ZERO_USES: IdentUses = { reads: 0, writes: 0, nested: 0 };

/**
 * `registerUses(stmts)` **only if it is already memoised** — never a fresh
 * walk, `undefined` otherwise. For a caller that has a second, independent
 * way to answer its question (`expr-rebuild`'s `isDeadAfter`: D-b's
 * whole-function counts *or* a local liveness scan, an `||` of two pure
 * predicates) this is what makes "try the cheap one first" honest: the
 * counts are cheap only when the map has already been paid for, and asking
 * for it unconditionally would turn a bounded scan into a whole-list walk
 * on every site where the scan alone would have sufficed.
 */
export function registerUsesIfMemoised(stmts: readonly Stmt[]): ReadonlyMap<string, IdentUses> | undefined {
  const m = registerUsesMemo.get(stmts);
  if (m !== undefined) shadowCheckIfCarried(stmts, m);
  return m;
}

/**
 * Carry `registerUses` across one already-proven splice, instead of letting
 * the next caller rebuild it from scratch.
 *
 * The caller must have proven, position by position, that `after` is
 * `before` with the window `[lo, hiBefore)` replaced by `[lo, hiAfter)` and
 * every other position unchanged (`expr-rebuild/check.ts`'s
 * `verifyExpectedShape` does exactly that, before calling this).
 * `beforeMid`/`afterMid` are `registerUses` of those two windows — the same
 * two maps `registerUseDelta` needs anyway, so this costs no extra walk.
 *
 * `countUses` is a plain left-to-right accumulation with no cross-statement
 * state, so `registerUses` is concatenative: writing `before = pre ++
 * beforeMid ++ post` and `after = pre ++ afterMid ++ post` for the same
 * `pre`/`post`, `uses(after) = uses(before) - uses(beforeMid) +
 * uses(afterMid)` componentwise, the `pre`/`post` terms cancelling exactly.
 * That is the identity `registerUseDelta` already relies on, applied to
 * every name at once rather than to one register.
 *
 * Cost: `O(distinct register names)` for the shallow map copy plus the two
 * windows the caller already computed — never `O(list.length)`. Without it,
 * every applied site gives the edited list a fresh array identity, so the
 * next driver iteration's `registerUses(ctx.fnBody)` is a cold whole-list
 * walk: a `Theta(sites x list.length)` term worth ~40% of the CPU on a
 * module-root-shaped function (`docs/BUGS.md`'s superlinear-pass row,
 * part 5; `a removed report`).
 *
 * A no-op when `before`'s own map was never memoised (nothing to derive
 * from) or `after`'s already is. Never mutates a cached entry in place: the
 * shallow copy shares the unchanged names' count objects, and every changed
 * name gets a fresh one.
 */
export function noteRegisterUsesSplice(before: readonly Stmt[], after: readonly Stmt[], beforeMid: ReadonlyMap<string, IdentUses>, afterMid: ReadonlyMap<string, IdentUses>): void {
  // Recorded unconditionally: when `before` is a nested list, the driver
  // applies this same window to the whole function (`carryFnBodyFacts`),
  // which consumes and clears the slot on every splice.
  lastSpliceWindow = { before, after, beforeMid, afterMid };
  const base = registerUsesMemo.get(before);
  if (base === undefined || registerUsesMemo.has(after)) return;
  registerUsesMemo.set(after, applyUsesDelta(base, beforeMid, afterMid));
  carriedRegisterUses.add(after);
}

/** The window the most recent `noteRegisterUsesSplice` proved, for the
 *  driver's `carryFnBodyFacts` right after it splices that same `after`.
 *  A single slot, read and cleared on every splice, never a map: a map keyed
 *  on `after` holding `before` strongly chained every earlier generation of
 *  the edited list alive (each `before` was the previous `after` key) until
 *  the function's final body died -- unbounded memory on a long fold run.
 *  The slot holds at most one window, only until the next splice. */
let lastSpliceWindow: { readonly before: readonly Stmt[]; readonly after: readonly Stmt[]; readonly beforeMid: ReadonlyMap<string, IdentUses>; readonly afterMid: ReadonlyMap<string, IdentUses> } | undefined;

/** Test hook: whether a splice window is currently held (finding 1's pin). */
export function _hasPendingSpliceWindowForTests(): boolean {
  return lastSpliceWindow !== undefined;
}

/**
 * P-1 F1 (design/p1-perf-plan.md): carry the whole function's `registerUses`
 * across a splice of a **nested** list. `noteRegisterUsesSplice` keys on the
 * edited list, so on its own it only helps when that list is `fnBody`; for a
 * fold inside an `if`/loop/`try`/`switch`/`labeled` body the driver's
 * `spliceList` makes a fresh `fnBody` that no memo knows, and the next
 * iteration paid a cold whole-function walk.
 *
 * Exact for the same reason the root carry is: `countUses` sums left to
 * right and enters every same-frame sub-list `spliceList` can reach (the
 * compound bodies and the `sameFrame` resume closure; never another `func`),
 * so with `list` replaced by `after` at exactly one place (`hits === 1`) and
 * `after` = `list` with one proven window edit, `uses(next) = uses(current) -
 * uses(beforeMid) + uses(afterMid)`. Any other case (no recorded window, a
 * window recorded for a different `list`/`after`, zero or several occurrences, no
 * warm base, or `next` already known) leaves the memo cold, which is always
 * correct.
 */
export function carryFnBodyFacts(current: readonly Stmt[], next: readonly Stmt[], list: readonly Stmt[], after: readonly Stmt[], hits: number): void {
  const win = lastSpliceWindow;
  lastSpliceWindow = undefined; // consumed by every splice, root or nested
  if (list === current || hits !== 1) return; // root edits: `noteRegisterUsesSplice` already did it
  if (win === undefined || win.after !== after || win.before !== list) return;
  const base = registerUsesMemo.get(current);
  if (base === undefined || registerUsesMemo.has(next)) return;
  registerUsesMemo.set(next, applyUsesDelta(base, win.beforeMid, win.afterMid));
  carriedRegisterUses.add(next);
}

/** `base - beforeMid + afterMid`, componentwise, as a fresh map that shares
 *  the unchanged names' count objects. */
function applyUsesDelta(base: ReadonlyMap<string, IdentUses>, beforeMid: ReadonlyMap<string, IdentUses>, afterMid: ReadonlyMap<string, IdentUses>): ReadonlyMap<string, IdentUses> {
  const next = new Map<string, IdentUses>(base);
  const touched = new Set<string>(beforeMid.keys());
  for (const name of afterMid.keys()) touched.add(name);
  for (const name of touched) {
    const b = base.get(name) ?? ZERO_USES;
    const m = beforeMid.get(name) ?? ZERO_USES;
    const a = afterMid.get(name) ?? ZERO_USES;
    const reads = b.reads - m.reads + a.reads;
    const writes = b.writes - m.writes + a.writes;
    const nested = b.nested - m.nested + a.nested;
    // `countUses` only ever creates an entry when it bumps one, so a cold
    // walk never yields an all-zero entry either — deleting keeps the
    // derived map key-for-key identical to a cold `registerUses(after)`.
    if (reads === 0 && writes === 0 && nested === 0) next.delete(name);
    else next.set(name, { reads, writes, nested });
  }
  return next;
}

/** The one traversal behind `identUses`/`identUsesMany`/`registerUses`:
 *  counts every name `wanted` accepts; enters nested `func` bodies only when
 *  `followNested`, and even then never credits a register name there. */
function countUses(stmts: readonly Stmt[], wanted: (name: string) => boolean, followNested: boolean): Map<string, IdentUses> {
  const counts = new Map<string, { reads: number; writes: number; nested: number }>();
  const bump = (name: string, inNested: boolean, isWrite: boolean): void => {
    if (!wanted(name)) return;
    let c = counts.get(name);
    if (c === undefined) {
      c = { reads: 0, writes: 0, nested: 0 };
      counts.set(name, c);
    }
    if (inNested) {
      if (!isRegisterName(name)) c.nested++;
    } else if (isWrite) c.writes++;
    else c.reads++;
  };
  const visitExpr = (e: Expr, inNested: boolean): void => {
    switch (e.k) {
      case "ident":
        bump(e.name, inNested, false);
        return;
      case "assign":
        if (e.target.k === "ident") bump(e.target.name, inNested, true);
        else visitExpr(e.target, inNested);
        visitExpr(e.value, inNested);
        return;
      case "member":
        visitExpr(e.obj, inNested);
        if (e.computed) visitExpr(e.prop, inNested);
        return;
      case "call":
      case "new":
        visitExpr(e.callee, inNested);
        e.args.forEach((a) => visitExpr(a, inNested));
        return;
      case "bin":
      case "logical":
        visitExpr(e.left, inNested);
        visitExpr(e.right, inNested);
        return;
      case "unary":
        visitExpr(e.arg, inNested);
        return;
      case "cond":
        visitExpr(e.test, inNested);
        visitExpr(e.then, inNested);
        visitExpr(e.else, inNested);
        return;
      case "array":
        e.elements.forEach((x) => visitExpr(x, inNested));
        return;
      case "object":
        e.props.forEach((p) => propParts(p).forEach((x) => visitExpr(x, inNested)));
        return;
      case "spread": // F17
        visitExpr(e.arg, inNested);
        return;
      case "optmember": // F18 (bench 2026-11-24: an `r?.x` read was invisible here)
        visitExpr(e.obj, inNested);
        if (e.computed) visitExpr(e.prop, inNested);
        return;
      case "optcall": // F18
        visitExpr(e.callee, inNested);
        for (const a of e.args) visitExpr(a, inNested);
        return;
      case "await": // F25-1
        visitExpr(e.arg, inNested);
        return;
      case "yield":
        if (e.arg !== null) visitExpr(e.arg, inNested);
        return;
      case "seq":
        e.exprs.forEach((x) => visitExpr(x, inNested));
        return;
      case "template": // F14
        e.exprs.forEach((x) => visitExpr(x, inNested));
        return;
      case "tagged": // F14
        visitExpr(e.tag, inNested);
        visitExpr(e.quasi, inNested);
        return;
      case "jsx": // D20
        jsxParts(e).forEach((x) => visitExpr(x, inNested));
        if (e.tagDisplay !== undefined) visitExpr(e.tagDisplay, inNested); // printed in place of the tag (walkaudit-1130)
        return;
      case "destructure": {
        // Sweep 2026-11-24 S3: a pattern default can assign a register
        // (`groups: r3 = (r2 = new Array(1), r4 = [...], r2[0] = r4, r2)`);
        // invisible here, F26 (`hoistRegisterInits`) turned a LATER
        // `r4 = a1` into `let r4 = a1`, and the default then read `r4` in
        // its TDZ. Source first, then each element in pattern order: its
        // default, then the binding it writes.
        visitExpr(e.source, inNested);
        const pat = (p: Pattern): void => {
          if (p.k === "pid") bump(p.name, inNested, true);
          else if (p.k === "parr") p.elements.forEach(el);
          else p.props.forEach((x) => el(x.value));
        };
        const el = (x: PatternElement): void => {
          if (x.k === "hole") return;
          if (x.k === "pel" && x.init !== undefined) visitExpr(x.init, inNested);
          pat(x.target);
        };
        pat(e.pattern);
        return;
      }
      case "class": // F24-1: a member value is the `func` expression it is.
        classParts(e).forEach((x) => visitExpr(x, inNested));
        for (const m of e.members) if (m.value !== null && m.kind !== "field") visitExpr(m.value, inNested);
        return;
      case "func":
        // `sameFrame` (see `Expr`'s `func` doc, `src/emit/ast.ts`): the
        // generator/async resume closure is not a second Hermes function —
        // it is this frame's own state machine, sharing its registers — so
        // it is transparent to `countUses`: visited with `inNested`
        // unchanged, register names included, exactly like any other
        // statement in this same list.
        if (e.sameFrame === true) {
          for (const param of e.params) if (param.init !== undefined) visitExpr(param.init, inNested);
          visitStmts(e.body, inNested);
          return;
        }
        // Otherwise a separate register frame (see `IdentUses.nested`'s
        // doc): a register name can never be the same binding in there, so
        // skip it entirely rather than let a coincidentally-same-numbered
        // local count as a "nested" use of this frame's `name`. A param
        // default runs in that same nested frame (it is per-call, not
        // per-definition — see `effectSequence`'s `func` case), never this
        // one's, so it follows the exact same rule as the body.
        if (followNested) {
          for (const param of e.params) if (param.init !== undefined) visitExpr(param.init, true);
          visitStmts(e.body, true);
        }
        return;
      default:
        return; // lit, this, argumentsObject
    }
  };
  const visitStmts = (list: readonly Stmt[], inNested: boolean): void => {
    for (const s of list) {
      switch (s.k) {
        case "expr":
          visitExpr(s.expr, inNested);
          break;
        case "init":
          bump(s.name, inNested, true);
          visitExpr(s.value, inNested);
          break;
        case "if":
          visitExpr(s.test, inNested);
          visitStmts(s.then, inNested);
          visitStmts(s.else, inNested);
          break;
        case "while":
          if (s.test !== undefined) visitExpr(s.test, inNested);
          visitStmts(s.body, inNested);
          break;
        case "do-while":
          visitExpr(s.test, inNested);
          visitStmts(s.body, inNested);
          break;
        case "for":
          if (s.init !== null) visitExpr(s.init, inNested);
          visitExpr(s.test, inNested);
          if (s.update !== null) visitExpr(s.update, inNested);
          visitStmts(s.body, inNested);
          break;
        case "for-in":
        case "for-of":
          // `left` is the loop's own binding — a declaration site, same as
          // `init`'s name, not a read of whatever it held before.
          if (s.left.k === "ident") bump(s.left.name, inNested, true);
          else visitExpr(s.left, inNested);
          visitExpr(s.right, inNested);
          visitStmts(s.body, inNested);
          break;
        case "labeled":
          visitStmts(s.body, inNested);
          break;
        case "return":
          if (s.arg !== null) visitExpr(s.arg, inNested);
          break;
        case "throw":
          visitExpr(s.arg, inNested);
          break;
        case "try":
          visitStmts(s.block, inNested);
          visitStmts(s.handler, inNested);
          visitStmts(s.finalizer ?? [], inNested); // spec 30
          break;
        case "switch":
          visitExpr(s.disc, inNested);
          for (const c of s.cases) {
            if (c.test !== null) visitExpr(c.test, inNested);
            visitStmts(c.body, inNested);
          }
          break;
        case "classdecl": // F24-1
          visitExpr(s.value, inNested);
          break;
        case "func":
          // Same boundary as the `Expr` "func" case above.
          if (followNested) {
            for (const param of s.params) if (param.init !== undefined) visitExpr(param.init, true);
            visitStmts(s.body, true);
          }
          break;
        case "iife":
          visitStmts(s.body, inNested);
          break;
        default:
          break; // decl, break, continue, directive, comment, raw
      }
    }
  };
  visitStmts(stmts, false);
  return counts;
}

// ---------------------------------------------------------------------------
// def/use over `rN` registers, by pre-order statement index.
// ---------------------------------------------------------------------------

// F15 (docs/specs/passes/19-reg-split.md §3.1): a register name is `rN` or,
// once `reg-split` has split a multi-web register, `rN_j` (`j` >= 2, one
// suffix, the web's 1-based ordinal) — never a second suffix, never on `j`
// alone. Every consumer below (`defUse`/`identUses`/`registerUses`/
// `effectSequence`/the F10 finaliser) already keys off `isRegisterName`, so
// widening this one regex is the pass's entire framework surface: a split
// name is still "just a scratch slot", still frame-local, still dropped by
// F10 when dead.
const REG_RE = /^r\d+(?:_\d+)?$/;

/** `true` for a Hermes register name (`r0`, `r17`, …) or a `reg-split`-made
 *  web variable (`r0_2`, `r17_3`, …) — the only names `defUse`/
 *  `effectSequence` treat as "just a scratch slot" rather than a visible
 *  binding. Exported so `src/passes/index.ts`'s F10 finaliser (which needs
 *  the same test to decide which of a function's leading `decl let r0…rN`
 *  are still live) does not duplicate it. */
export function isRegisterName(name: string): boolean {
  return REG_RE.test(name);
}

export interface DefUse {
  readonly defs: number[];
  readonly reads: number[];
}

/** Shared walk behind `defUse` and `incrementalDefUse` (below): identical
 *  traversal, but the position assigned to each statement comes from
 *  `nextAt(s)` instead of a hardcoded counter, so a caller that needs
 *  positions to survive a splice unrenumbered (persistent keys, not plain
 *  indices) can supply its own generator without duplicating this ~120-line
 *  switch. `nextAt` is called exactly once per statement, in the same
 *  pre-order `defUse`'s doc comment describes. */
function defUseWalk(stmts: readonly Stmt[], nextAt: (s: Stmt) => number): Map<string, DefUse> {
  const out = new Map<string, DefUse>();
  const rec = (name: string, kind: keyof DefUse, at: number): void => {
    if (!isRegisterName(name)) return;
    let e = out.get(name);
    if (e === undefined) {
      e = { defs: [], reads: [] };
      out.set(name, e);
    }
    e[kind].push(at);
  };
  const visitExpr = (e: Expr, at: number): void => {
    switch (e.k) {
      case "ident":
        rec(e.name, "reads", at);
        return;
      case "assign":
        if (e.target.k === "ident") rec(e.target.name, "defs", at);
        else visitExpr(e.target, at);
        visitExpr(e.value, at);
        return;
      case "member":
        visitExpr(e.obj, at);
        if (e.computed) visitExpr(e.prop, at);
        return;
      case "call":
      case "new":
        visitExpr(e.callee, at);
        e.args.forEach((a) => visitExpr(a, at));
        return;
      case "bin":
      case "logical":
        visitExpr(e.left, at);
        visitExpr(e.right, at);
        return;
      case "unary":
        visitExpr(e.arg, at);
        return;
      case "cond":
        visitExpr(e.test, at);
        visitExpr(e.then, at);
        visitExpr(e.else, at);
        return;
      case "array":
        e.elements.forEach((x) => visitExpr(x, at));
        return;
      case "object":
        e.props.forEach((p) => propParts(p).forEach((x) => visitExpr(x, at)));
        return;
      case "spread": // F17
        visitExpr(e.arg, at);
        return;
      case "optmember": // F18 (bench 2026-11-24: an `r?.x` read was invisible here)
        visitExpr(e.obj, at);
        if (e.computed) visitExpr(e.prop, at);
        return;
      case "optcall": // F18
        visitExpr(e.callee, at);
        for (const a of e.args) visitExpr(a, at);
        return;
      case "await": // F25-1
        visitExpr(e.arg, at);
        return;
      case "yield":
        if (e.arg !== null) visitExpr(e.arg, at);
        return;
      case "seq":
        e.exprs.forEach((x) => visitExpr(x, at));
        return;
      case "template": // F14
        e.exprs.forEach((x) => visitExpr(x, at));
        return;
      case "tagged": // F14
        visitExpr(e.tag, at);
        visitExpr(e.quasi, at);
        return;
      case "jsx": // D20
        jsxParts(e).forEach((x) => visitExpr(x, at));
        if (e.tagDisplay !== undefined) visitExpr(e.tagDisplay, at); // printed in place of the tag (walkaudit-1130)
        return;
      case "destructure": {
        // walkaudit-1130: a destructure and a class were invisible here, so
        // `expressionOnlyCheck`'s read-before-def check could not see a
        // register read by a pattern source/default or a computed class key,
        // or written by a pattern target. Source, then per element its
        // default and the binding it writes (countUses' order).
        visitExpr(e.source, at);
        const pat = (p: Pattern): void => {
          if (p.k === "pid") rec(p.name, "defs", at);
          else if (p.k === "parr") p.elements.forEach(el);
          else p.props.forEach((x) => el(x.value));
        };
        const el = (x: PatternElement): void => {
          if (x.k === "hole") return;
          if (x.k === "pel" && x.init !== undefined) visitExpr(x.init, at);
          pat(x.target);
        };
        pat(e.pattern);
        return;
      }
      default:
        exprChildren(e).forEach((x) => visitExpr(x, at)); // class: classParts; nothing for lit, this, argumentsObject, func (separate frame)
        return;
    }
  };
  const visitStmts = (list: readonly Stmt[]): void => {
    for (const s of list) {
      const at = nextAt(s);
      switch (s.k) {
        case "expr":
          visitExpr(s.expr, at);
          break;
        case "init":
          rec(s.name, "defs", at);
          visitExpr(s.value, at);
          break;
        case "if":
          visitExpr(s.test, at);
          visitStmts(s.then);
          visitStmts(s.else);
          break;
        case "while":
          if (s.test !== undefined) visitExpr(s.test, at);
          visitStmts(s.body);
          break;
        case "do-while":
          visitExpr(s.test, at);
          visitStmts(s.body);
          break;
        case "for":
          if (s.init !== null) visitExpr(s.init, at);
          visitExpr(s.test, at);
          if (s.update !== null) visitExpr(s.update, at);
          visitStmts(s.body);
          break;
        case "for-in":
        case "for-of":
          if (s.left.k === "ident") rec(s.left.name, "defs", at);
          else visitExpr(s.left, at);
          visitExpr(s.right, at);
          visitStmts(s.body);
          break;
        case "labeled":
          visitStmts(s.body);
          break;
        case "return":
          if (s.arg !== null) visitExpr(s.arg, at);
          break;
        case "throw":
          visitExpr(s.arg, at);
          break;
        case "try":
          visitStmts(s.block);
          visitStmts(s.handler);
          visitStmts(s.finalizer ?? []); // spec 30
          break;
        case "switch":
          visitExpr(s.disc, at);
          for (const c of s.cases) {
            if (c.test !== null) visitExpr(c.test, at);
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

/** `rN` defs/reads only (this is expr-rebuild's register-liveness question,
 *  not a general def/use table) — indexed by the statement's own pre-order
 *  position in `stmts` (nested statements get later indices than the
 *  statement containing them, assigned before recursing into it). A nested
 *  `func`'s own registers belong to a different frame and are not counted. */
export function defUse(stmts: readonly Stmt[]): Map<string, DefUse> {
  let index = 0;
  return defUseWalk(stmts, () => index++);
}

/** #37732: the registers whose value on entry to `stmts` may be read before
 *  being *unconditionally* redefined -- the sound form of the "`reads.some(r
 *  <= firstDef)`" deadness test over `defUse`, which took the first def in
 *  pre-order, even one nested in an `if` arm (a throwing path's scratch reuse
 *  of the register, react-navigation fn#11288's `r9 = HermesInternal.concat`
 *  in an invariant's message), as a kill for every later read. Here only a
 *  plain `rN = e;` statement kills, and only while control is sure to reach
 *  it: at this level until the first statement that may leave the sequence
 *  early (a `break`/`continue` to a label it does not itself declare); a
 *  `labeled` block's own leading kills (before its own first such statement)
 *  count after it, an `if` arm's kills only for that arm's later reads.
 *  Reads in a statement are taken before its own def (`rN = rN + 1` reads).
 *  Conservative otherwise: every read inside a loop/`try`/`switch`/`iife`
 *  counts. */
export function liveOnEntry(stmts: readonly Stmt[]): ReadonlySet<string> {
  const live = new Set<string>();
  const addReads = (s: Stmt, killed: ReadonlySet<string>): void => {
    for (const [r, du] of defUse([s])) if (du.reads.length > 0 && !killed.has(r)) live.add(r);
  };
  const scan = (xs: readonly Stmt[], killedIn: ReadonlySet<string>): ReadonlySet<string> => {
    const killed = new Set(killedIn);
    const made = new Set<string>();
    let sure = true;
    for (const s of xs) {
      if (s.k === "labeled") {
        const sub = scan(s.body, killed);
        if (sure) for (const r of sub) { killed.add(r); made.add(r); }
        if (leavesEarly(s)) sure = false;
        continue;
      }
      if (s.k === "if") {
        // Each arm sees the kills before it; an arm's own kills only cover
        // its own later reads (they do not dominate the code after the if).
        addReads({ k: "expr", expr: s.test }, killed);
        scan(s.then, killed);
        scan(s.else, killed);
        if (leavesEarly(s)) sure = false;
        continue;
      }
      const xr = (e: Expr | null | undefined): void => {
        if (e !== null && e !== undefined) addReads({ k: "expr", expr: e }, killed);
      };
      // Compound statements: headers read with the kills before them; each
      // nested list scans sequentially from those kills, and its own kills
      // never dominate the code after it (a loop may run zero times).
      let compound = true;
      switch (s.k) {
        case "while":
          xr(s.test);
          scan(s.body, killed);
          break;
        case "do-while":
          scan(s.body, killed);
          xr(s.test);
          break;
        case "for":
          xr(s.init);
          xr(s.test);
          scan(s.body, killed);
          xr(s.update);
          break;
        case "for-in":
        case "for-of":
          xr(s.right);
          if (s.left.k !== "ident") xr(s.left);
          scan(s.body, s.left.k === "ident" ? new Set([...killed, s.left.name]) : killed);
          break;
        case "try":
          scan(s.block, killed);
          scan(s.handler, killed);
          scan(s.finalizer ?? [], killed);
          break;
        case "switch":
          xr(s.disc);
          for (const c of s.cases) {
            xr(c.test);
            scan(c.body, killed);
          }
          break;
        case "iife":
          scan(s.body, killed);
          break;
        default:
          compound = false;
      }
      if (compound) {
        if (leavesEarly(s)) sure = false;
        continue;
      }
      addReads(s, killed);
      if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") {
        if (sure && isRegisterName(s.expr.target.name)) { killed.add(s.expr.target.name); made.add(s.expr.target.name); }
      } else if (s.k === "break" || s.k === "continue" || leavesEarly(s)) sure = false;
    }
    return made;
  };
  scan(stmts, new Set());
  return live;
}

/** liveaudit-1130, checker side: a register that is live on entry to `after`
 *  (some read may see the value it held before the list) but was not live on
 *  entry to `before` -- a deletion or rewrite exposed a read to an older value
 *  (a deleted store was the only sure definition on some path). A rung that
 *  only deletes truly dead stores can never cause this: deleting a store that
 *  certainly reaches no read changes no read's reaching value. Null when none.
 *  Independent of each matcher's own deadness proof; incomplete (a register
 *  already conservatively live in `before` is not re-examined). */
export function newlyLiveOnEntry(before: readonly Stmt[], after: readonly Stmt[]): string | null {
  const was = liveOnEntry(before);
  for (const r of liveOnEntry(after)) if (!was.has(r)) return r;
  return null;
}

/** liveaudit-1130, checker side: the first deleted register store (statement
 *  -> register) whose register an exception edge out of its list can carry to
 *  a handler/finalizer read (`exceptionLiveRegisters`), or null. A later plain
 *  overwrite in the same `try` block does not kill it: the code between may
 *  throw first. */
export function exceptionLiveDeletion(fnBody: readonly Stmt[], deleted: ReadonlyMap<Stmt, string>): string | null {
  if (deleted.size === 0) return null;
  for (const list of stmtLists(fnBody, { sameFrame: true })) {
    for (const s of list) {
      const reg = deleted.get(s);
      if (reg !== undefined && exceptionLiveRegisters(fnBody, list).has(reg)) return reg;
    }
  }
  return null;
}

/** liveaudit2-1130: may the value `reg` holds after `list[i]` (a store of
 *  it) be read? The rest of `list`, then `continuationAfter` (a nested list's
 *  own tail is never the rest of the frame), scanned with `liveOnEntry` (only
 *  a sure top-level overwrite kills), plus the exception edge out of `list`
 *  (`exceptionLiveRegisters`). The matcher-side form of `deletedStoreLive`. */
export function storeLiveAfter(fnBody: readonly Stmt[], list: readonly Stmt[], i: number, reg: string): boolean {
  if (liveOnEntry([...list.slice(i + 1), ...continuationAfter(fnBody, list)]).has(reg)) return true;
  return exceptionLiveRegisters(fnBody, list).has(reg);
}

/** liveaudit2-1130, checker side: the first deleted register store
 *  (statement -> register) of `fnBody`'s frame whose value a later read may
 *  see (`storeLiveAfter`), or null. */
export function deletedStoreLive(fnBody: readonly Stmt[], deleted: ReadonlyMap<Stmt, string>): string | null {
  if (deleted.size === 0) return null;
  for (const list of stmtLists(fnBody, { sameFrame: true })) {
    for (let i = 0; i < list.length; i++) {
      const reg = deleted.get(list[i]!);
      if (reg !== undefined && storeLiveAfter(fnBody, list, i, reg)) return reg;
    }
  }
  return null;
}

/** liveaudit-1130, checker side: a register with fewer writes in `after`
 *  than in `before` (a store was deleted or folded away) that an exception
 *  edge out of `before` can carry to a handler/finalizer read, or null. For a
 *  rung whose deleted stores must be dead on every edge, including the
 *  exceptional one a later overwrite in the same `try` block does not cover. */
export function droppedExceptionLiveWrite(fnBody: readonly Stmt[], before: readonly Stmt[], after: readonly Stmt[]): string | null {
  const live = exceptionLiveRegisters(fnBody, before);
  if (live.size === 0) return null;
  const was = registerUses(before);
  const now = registerUses(after);
  for (const r of live) if ((now.get(r)?.writes ?? 0) < (was.get(r)?.writes ?? 0)) return r;
  return null;
}

/** A `break`/`continue` inside `s` to a label `s` does not declare (or an
 *  unlabeled one: conservatively an exit). Nested functions are their own
 *  label space and are skipped. */
export function leavesEarly(s: Stmt): boolean {
  const declared = new Set<string>();
  let out = false;
  // `loops`/`breakables`: enclosing loops / loops+switches inside `s`, the
  // targets of an unlabeled `continue` / `break`.
  const go = (xs: readonly Stmt[], loops: number, breakables: number): void => {
    for (const x of xs) {
      if (out) return;
      switch (x.k) {
        case "break":
          if (x.label === null ? breakables === 0 : !declared.has(x.label)) out = true;
          break;
        case "continue":
          if (x.label === null ? loops === 0 : !declared.has(x.label)) out = true;
          break;
        case "labeled":
          declared.add(x.label);
          go(x.body, loops, breakables);
          break;
        case "if":
          go(x.then, loops, breakables);
          go(x.else, loops, breakables);
          break;
        case "while":
        case "do-while":
        case "for":
        case "for-in":
        case "for-of":
          if (x.label !== null) declared.add(x.label);
          go(x.body, loops + 1, breakables + 1);
          break;
        case "iife":
          go(x.body, 0, 0);
          break;
        case "try":
          go(x.block, loops, breakables);
          go(x.handler, loops, breakables);
          go(x.finalizer ?? [], loops, breakables);
          break;
        case "switch":
          for (const c of x.cases) go(c.body, loops, breakables + 1);
          break;
        default:
          break;
      }
    }
  };
  go([s], 0, 0);
  return out;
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
        // computed keys and its field initialisers, in that order, and
        // nothing else -- a method body is not run. The own-property
        // definitions the class performs are exactly the ones the
        // `class-recover` rung declares it deleted, so they are accounted for
        // by that rung's class-shape checker (spec 24 section 3.4), not here.
        classParts(e).forEach(visitExpr);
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
  const applied: AppliedRecord[] = [];
  const abandoned: AbandonedRecord[] = [];
  const diagnostics: Diagnostic[] = [];
  const appliedNames: string[] = [];
  let current = fnBody;

  let interposed = interpose === undefined;
  const budget = astPassWorkBudget();
  const shadow = process.env.HBC2JS_PERF_SHADOW === "1";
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
    // P-1 F2: per pass iteration, never shared with a rerun entry or across
    // functions, and dropped with the pass on a budget or parse revert.
    const nc: NullCertState | null = pass.nullCertificate !== undefined && nullCertificatesEnabled ? { certs: new WeakMap(), sink: null, shadow } : null;
    const refuse = (node: unknown, reason: string): void => {
      if (nc !== null && nc.sink !== null) nc.sink.push([node, reason]);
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
      const ctx: PassContext = { ...base, applied: appliedNames, fnBody: current, refuse };
      const site = firstAstMatch(current, pass, ctx, refused, nc);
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
      spliceHits = 0;
      const next = spliceList(current, list, after);
      carryFnBodyFacts(current, next, list, after, spliceHits);
      current = next;
      applied.push({ pass: pass.name, at: match.at });
      firedHere = true;
    }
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

// ---------------------------------------------------------------------------
// P-1 F2 null certificates (design/p1-f2-null-certificate.md). A pass that
// defines `nullCertificate` lets the driver skip re-matching a list whose
// identity is unchanged and whose certificate still holds; the refusals the
// null match made are recorded here (not by the pass) and replayed in order.
// `work` is still charged per round in full, so `W_PASS_BUDGET` is unchanged.
// ---------------------------------------------------------------------------

type Refusal = readonly [unknown, string];
interface NullCertMemo {
  readonly cert: NullCertificate;
  readonly refusals: readonly Refusal[];
}
interface NullCertState {
  readonly certs: WeakMap<readonly Stmt[], NullCertMemo>;
  /** Refusals of the `match` in flight (null when not recording). */
  sink: Refusal[] | null;
  /** `HBC2JS_PERF_SHADOW=1`, read once per `applyAstPasses` call. */
  readonly shadow: boolean;
}

let nullCertificatesEnabled = true;
const nullCertStats = { hits: 0, misses: 0, issued: 0 };
let nullCertRefusalSpy: ((kind: "recorded" | "replayed", list: readonly Stmt[], refusals: readonly Refusal[]) => void) | undefined;
/** Test hook: run the same input with certificates on and off. */
export function _setNullCertificatesForTests(enabled: boolean): void {
  nullCertificatesEnabled = enabled;
}
/** Test hook: hits (re-match skipped), misses (a certificate existed but no
 *  longer held), issued (certificates stored). */
export function _nullCertStatsForTests(): { readonly hits: number; readonly misses: number; readonly issued: number } {
  return { ...nullCertStats };
}
export function _resetNullCertStatsForTests(): void {
  nullCertStats.hits = nullCertStats.misses = nullCertStats.issued = 0;
}
/** Test hook: sees every recorded refusal sequence and every replay. */
export function _setNullCertRefusalSpyForTests(spy: typeof nullCertRefusalSpy): void {
  nullCertRefusalSpy = spy;
}

function sameRefusals(a: readonly Refusal[], b: readonly Refusal[]): string | null {
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    const x = a[k];
    const y = b[k];
    if (x === undefined || y === undefined || x[0] !== y[0] || x[1] !== y[1]) return `refusal #${k}: certified ${x === undefined ? "none" : x[1]}, real ${y === undefined ? "none" : y[1]}`;
  }
  return null;
}

function firstAstMatch(fnBody: readonly Stmt[], pass: StmtListPass, ctx: PassContext, refused: ReadonlySet<readonly Stmt[]>, nc: NullCertState | null): { list: readonly Stmt[]; match: NonNullable<ReturnType<StmtListPass["match"]>> } | null {
  for (const list of stmtLists(fnBody, { sameFrame: pass.sameFrame === true })) {
    if (refused.has(list)) continue;
    let m: ReturnType<StmtListPass["match"]>;
    if (nc !== null) {
      const memo = nc.certs.get(list);
      if (memo !== undefined) {
        let holds: boolean;
        try {
          holds = memo.cert.holds(ctx);
        } catch (e) {
          throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw in nullCertificate.holds: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: ctx.functionIndex, section: "passes" });
        }
        if (holds) {
          nullCertStats.hits++;
          if (nc.shadow) {
            // Ground truth: the real match, its refusals forwarded as normal.
            const got: Refusal[] = [];
            nc.sink = got;
            try {
              m = pass.match(list, ctx);
            } catch (e) {
              throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw in match: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: ctx.functionIndex, section: "passes" });
            } finally {
              nc.sink = null;
            }
            const diff = m !== null ? `match returned a site at @${m.at.offset}` : sameRefusals(memo.refusals, got);
            if (diff !== null) throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `null-certificate mismatch: pass ${pass.name} fn#${ctx.functionIndex} list@${firstOffset(list)}: ${diff}`, { functionIndex: ctx.functionIndex, section: "passes" });
          } else {
            nullCertRefusalSpy?.("replayed", list, memo.refusals);
            for (const [n, r] of memo.refusals) ctx.refuse?.(n, r);
          }
          continue;
        }
        nullCertStats.misses++;
      }
      nc.sink = [];
    }
    let certCrash: Hbc2jsError | null = null;
    try {
      m = pass.match(list, ctx);
      if (nc !== null) {
        const got = nc.sink ?? [];
        nc.sink = null;
        let cert: NullCertificate | undefined;
        if (m === null) {
          try {
            cert = pass.nullCertificate!(list, ctx);
          } catch (e) {
            certCrash = new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw in nullCertificate: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: ctx.functionIndex, section: "passes" });
            throw certCrash;
          }
        }
        if (cert !== undefined) {
          nc.certs.set(list, { cert, refusals: got });
          nullCertStats.issued++;
          nullCertRefusalSpy?.("recorded", list, got);
        } else nc.certs.delete(list);
      }
    } catch (e) {
      if (e === certCrash) throw e;
      throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `pass "${pass.name}" threw in match: ${e instanceof Error ? e.message : String(e)}`, { functionIndex: ctx.functionIndex, section: "passes" });
    } finally {
      if (nc !== null) nc.sink = null;
    }
    if (m !== null) return { list, match: m };
  }
  return null;
}

/** A position for a mismatch message: the list's first statement offset if
 *  the emitter recorded one, else 0. */
function firstOffset(list: readonly Stmt[]): number {
  const s = list[0] as { readonly offset?: number } | undefined;
  return typeof s?.offset === "number" ? s.offset : 0;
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

