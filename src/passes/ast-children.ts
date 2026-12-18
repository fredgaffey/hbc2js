// Per-kind child enumeration over the stage-B AST (split out of ./ast-walk.ts,
// astwalk-split-1215, moved verbatim): the parts of jsx/class/object-prop
// nodes, `exprChildren` / `mapExprChildren` (one level), and the pattern walk.
// Imports nothing from the other ast-* modules (layer rank 0).
// Rungs never import this file (D12a): ./ast.ts re-exports the public names.
import type { Expr, Pattern, PatternElement } from "../emit/ast.ts";
import { expr as printExprAt } from "../emit/print.ts";
import { ErrorCode, Hbc2jsError } from "../errors.ts";

/** A new statement kind must fail typecheck in the hand-written `walk` / `mapStmtChildren` switches. */
export function assertNever(x: never): never {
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
