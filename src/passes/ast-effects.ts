// Moved verbatim from ./ast.ts (split slice A4, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).
import type { Expr, Stmt } from "../emit/ast.ts";
import { jsxToCall } from "../emit/ast.ts";
import { classDefinitionParts, walkPattern } from "./ast-children.ts";
import { isRegisterName } from "./ast-uses.ts";
import { exceptionLiveRegisters } from "./ast-defuse.ts";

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
