// Framework base layer for stage B (split out of ./ast.ts, deepen-liveness-1214):
// AST traversal (exprChildren/mapExpr/walk/mapStmts), the statement-list
// structure (stmtLists/continuationAfter/exceptionLiveRegisters/spliceList),
// and the uses / def-use / liveness helpers (registerUses, liveOnEntry,
// storeLiveAfter, ...). Moved verbatim. Everything here is what ./liveness.ts
// needs; it imports nothing from ./ast.ts (no ast.ts <-> liveness.ts cycle).
// Rungs never import this file (D12a): ./ast.ts re-exports the public names.
import type { Expr, Param, Pattern, PatternElement, Stmt } from "../emit/ast.ts";
import { expr as printExprAt } from "../emit/print.ts";
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import { childLists, mapChildLists } from "../emit/stmt-shape.ts";

/** A new statement kind must fail typecheck in the hand-written `walk` / `mapStmtChildren` switches. */
function assertNever(x: never): never {
  throw new Hbc2jsError(ErrorCode.E_INTERNAL, `unreachable statement kind: ${JSON.stringify(x)}`);
}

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
import type { JsxFactory } from "../emit/ast.ts";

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


/** F24-1: every sub-expression of a `class` node outside its method bodies:
 *  the `extends` expression, then per member its computed key and (for a
 *  field) its initialiser. This is MEMBER order, not evaluation order (all
 *  computed keys run before any static initialiser, and instance
 *  initialisers run per construction): a caller that needs the
 *  definition-time order uses `classDefinitionParts` (review of
 *  public-fields-1214, F5). A method body is deliberately absent. */
export function classParts(e: Extract<Expr, { k: "class" }>): readonly Expr[] {
  const out: Expr[] = [];
  if (e.superClass !== null) out.push(e.superClass);
  for (const m of e.members) {
    if (m.computed) out.push(m.key);
    if (m.kind === "field" && m.value !== null) out.push(m.value);
  }
  return out;
}

/** The parts of a `class` node that actually RUN when the class is defined,
 *  in evaluation order: the `extends` expression, every computed key, then
 *  every STATIC field initialiser. An instance field initialiser is
 *  absent for the same reason a method body is: it runs once per
 *  construction, inside [[Construct]], never at definition time (ES2024
 *  15.7.14 ClassDefinitionEvaluation vs. 10.2.1.3 InitializeInstanceElements).
 *  `classParts` stays the all-parts view that free-name and child walks need;
 *  `effectSequence` uses this one (design: parked-followups Item 1, 1.6). */
export function classDefinitionParts(e: Extract<Expr, { k: "class" }>): readonly Expr[] {
  const out: Expr[] = [];
  if (e.superClass !== null) out.push(e.superClass);
  // ClassDefinitionEvaluation evaluates every element's computed key first
  // (ClassElementEvaluation, in member order) and only then runs the static
  // field initialisers, in member order (review of public-fields-1214, F5).
  for (const m of e.members) if (m.computed) out.push(m.key);
  for (const m of e.members) if (m.kind === "field" && m.static && m.value !== null) out.push(m.value);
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

/** Replace `target` (by identity) with `repl`, rebuilding only the spine —
 *  mirrors `driver.ts`'s `splice`, at list granularity. Never descends into a
 *  `func` body: that is a different site's tree. */
export function spliceList(root: readonly Stmt[], target: readonly Stmt[], repl: readonly Stmt[]): readonly Stmt[] {
  if (root === target) return repl;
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
    // Same key order a cold walk produces: first-appearance order for the
    // names that occur (`all` is in that order), then the zero-fill in
    // `wanted` order, exactly as the loop below this branch does.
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
  if (m === undefined) {
    m = foldStmtRegisterUses(stmts);
    registerUsesMemo.set(stmts, m);
  }
  return m;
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
  return registerUsesMemo.get(stmts);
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
  const base = registerUsesMemo.get(before);
  if (base === undefined || registerUsesMemo.has(after)) return;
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
  registerUsesMemo.set(after, next);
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
export function defUseWalk(stmts: readonly Stmt[], nextAt: (s: Stmt) => number): Map<string, DefUse> {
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
  return liveAfterTail(fnBody, list, list.slice(i + 1)).has(reg);
}

/** The one copy of the all-edges liveness rule (`storeLiveAfter`, and every
 *  query of `./liveness.ts`): the names whose value just before `tail` runs
 *  (`tail` standing for the rest of `list`) may be read -- by `tail` then
 *  `continuationAfter(fnBody, list)` (`liveOnEntry`: only a sure top-level
 *  overwrite kills), or by a handler/finalizer an exception edge out of
 *  `list` reaches (`exceptionLiveRegisters`). Read-only; may share a memo. */
export function liveAfterTail(fnBody: readonly Stmt[], list: readonly Stmt[], tail: readonly Stmt[]): ReadonlySet<string> {
  const normal = liveOnEntry([...tail, ...continuationAfter(fnBody, list)]);
  const thrown = exceptionLiveRegisters(fnBody, list);
  if (thrown.size === 0) return normal;
  const out = new Set(normal);
  for (const r of thrown) out.add(r);
  return out;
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

