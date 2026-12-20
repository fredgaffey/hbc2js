// Framework base layer for stage B (split out of ./ast.ts, deepen-liveness-1214;
// split again in astwalk-split-1215): the recursive traversal `walk` and the
// identity-preserving rebuilding maps `mapExpr` / `mapStmts` / `mapPattern`
// (mutually recursive with `mapExpr`, so it lives here). Moved verbatim.
// The rest of the old file lives in ./ast-children.ts (one-level children),
// ./ast-sites.ts (statement lists, continuations, splice), ./ast-uses.ts
// (register/name use counts) and ./ast-defuse.ts (def-use, live-on-entry).
// Rungs never import this file (D12a): ./ast.ts re-exports the public names.
import type { Expr, Param, Pattern, PatternElement, Stmt, JsxFactory } from "../emit/ast.ts";
import { assertNever, classParts, jsxParts, propParts, walkPattern } from "./ast-children.ts";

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
