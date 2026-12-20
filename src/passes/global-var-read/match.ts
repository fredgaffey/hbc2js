// global-var-read -- docs/specs/passes/03-global-access.md section 9 (the
// companion of design single-use-register-inliner section 6).
//
// `GetById(globalObject, "p")` -- printed `globalThis.p`, or `rG.p` with
// `rG = globalThis` (the `GetGlobalObject` lowering) -- becomes the bare
// read `p` when the module's global code executes `DeclareGlobalVar "p"`.
// Hermes compiles a read of a name it knows to be a declared global to
// exactly this non-throwing `GetById`; the bare read is the source form.
//
// Why the bare read is equivalent (section 9.2):
//  - a `var`-declared global is a non-configurable own property of the
//    global object from global declaration instantiation on, before any
//    function of the script can run, so `p` resolves and never throws where
//    `globalThis.p` would have returned `undefined`;
//  - a global *lexical* `p` alongside `var p` is impossible: in one script
//    it is an early SyntaxError, across scripts GlobalDeclarationInstantiation
//    throws before the second script's code runs (and Hermes compiles a
//    top-level `let`/`const` to an environment slot, never to `GetById`);
//  - nothing the emitter binds may capture `p`: the function's own declared
//    names and synthetic names (`isShadowed`), and the bytecode names of the
//    function and every function that (transitively) creates it, which the
//    emitter may print as a binding function/class name -- refused whole;
//  - `with` does not exist in Hermes bytecode (hermesc rejects it), so a
//    bare name is never resolved against an object environment, and a bare
//    callee is called with `this` undefined exactly like `(0, globalThis.p)`.
// Only reads are folded: an assignment target, a `delete` operand, a method
// callee `G.p(...)` (its `this` is the global object) and an `incdec` site
// keep `globalThis.p` (D14: writes keep their form).
import type { Expr, Stmt } from "../ast.ts";
import { identUses, isRegisterName, isSafeIdentifier, mapExprChildren, walkFrame } from "../ast.ts";
import { declaredNames, isShadowed } from "../global-access/match.ts";
import type { Match, PassContext } from "../types.ts";

export interface GlobalVarEnv {
  /** `DeclareGlobalVar "name"` runs in the module's global code. */
  readonly declared: (name: string) => boolean;
  /** Bytecode names of this function and every function creating it. */
  readonly enclosingNames: ReadonlySet<string>;
}

export interface GlobalVarSite {
  readonly index: number;
  readonly names: readonly string[];
}

export type GlobalVarMatch = Match<readonly Stmt[], GlobalVarSite>;

const IMPLICIT = new Set(["undefined", "NaN", "Infinity", "globalThis", "arguments", "eval"]);

export function envOf(ctx: PassContext): GlobalVarEnv | null {
  const m = ctx.module;
  if (m === undefined || m.globalVarDeclared === undefined || m.enclosingFunctionNames === undefined) return null;
  return { declared: (n) => m.globalVarDeclared!(n), enclosingNames: m.enclosingFunctionNames(ctx.functionIndex) };
}

/** The emitter's own `GetGlobalObject` identifier: unmarked (a folded
 *  `globalThis` *property read* carries `global: true` and may have been
 *  reassigned by user code) and not rebound in this function. */
function isGlobalObjectIdent(e: Expr, fnBody: readonly Stmt[]): boolean {
  return e.k === "ident" && e.name === "globalThis" && e.global !== true && e.env !== true && !declaredNames(fnBody).has("globalThis");
}

const isGlobalStore = (s: Stmt, reg: string): boolean =>
  (s.k === "init" && s.name === reg && isGlobalObjectIdent(s.value, [])) ||
  (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg && isGlobalObjectIdent(s.expr.value, []));

/** Does the list `list` appear (by identity) inside statement `s`? */
function contains(s: Stmt, list: readonly Stmt[]): boolean {
  let found = false;
  const visit = (x: unknown): void => {
    if (found || x === null || typeof x !== "object") return;
    if (x === list) { found = true; return; }
    if (!Array.isArray(x) && (x as { k?: string }).k === "func") return;
    for (const v of Object.values(x as object)) visit(v);
  };
  visit(s);
  return found;
}

/** Register `reg` holds the global object when `list[i]` starts:
 *  (local) some `list[k]`, `k < i`, is `reg = globalThis` and nothing in
 *  `list[k+1..i-1]` writes `reg` -- a list is only entered at its start, so
 *  every arrival at `list[i]` (loop re-entry included) ran `list[k]`; or
 *  (whole-function) `reg`'s only write anywhere is one top-level
 *  `fnBody[k]` = `reg = globalThis` and `list[i]` sits in `fnBody[k']`,
 *  `k' > k`. Either way no closure mentions `reg`, and `list[i]` itself
 *  writes `reg` at most as its outermost store (after its reads). */
export function holdsGlobal(fnBody: readonly Stmt[], list: readonly Stmt[], i: number, reg: string): boolean {
  if (!isRegisterName(reg) || identUses(fnBody, reg).nested !== 0) return false;
  if (declaredNames(fnBody).has("globalThis")) return false;
  const s = list[i]!;
  const own = identUses([s], reg).writes;
  const outerStore = (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg) || (s.k === "init" && s.name === reg);
  if (own > (outerStore ? 1 : 0)) return false;
  for (let k = i - 1; k >= 0; k--) {
    if (isGlobalStore(list[k]!, reg)) return true;
    if (identUses([list[k]!], reg).writes !== 0) break;
  }
  if (identUses(fnBody, reg).writes !== 1) return false;
  const k = fnBody.findIndex((t) => isGlobalStore(t, reg));
  if (k < 0) return false;
  const k2 = list === fnBody ? i : fnBody.findIndex((t) => contains(t, list));
  return k2 > k;
}

/** `G.p` with `G` the global object at `list[i]` and `p` foldable here. */
function foldableName(e: Expr, fnBody: readonly Stmt[], list: readonly Stmt[], i: number, env: GlobalVarEnv): string | null {
  if (e.k !== "member" || e.computed || e.prop.k !== "lit") return null;
  const p = e.prop.text;
  if (!isSafeIdentifier(p) || IMPLICIT.has(p) || !env.declared(p) || env.enclosingNames.has(p) || isShadowed(p, fnBody)) return null;
  const g = e.obj;
  if (g.k !== "ident") return null;
  if (g.name === "globalThis") return isGlobalObjectIdent(g, fnBody) ? p : null;
  return holdsGlobal(fnBody, list, i, g.name) ? p : null;
}

const bare = (name: string): Expr => ({ k: "ident", name, global: true });

/** Rebuilds `e` with every foldable read replaced; `names` collects them.
 *  Never enters a nested `func`/`class` (separate frames). */
function foldExpr(e: Expr, f: (x: Expr) => string | null, names: string[]): Expr {
  const sub = (x: Expr): Expr => foldExpr(x, f, names);
  const keepMember = (m: Expr): Expr => (m.k === "member" ? { ...m, obj: sub(m.obj), prop: m.computed ? sub(m.prop) : m.prop } : m);
  switch (e.k) {
    case "func":
    case "class":
      return e;
    case "member": {
      const p = f(e);
      if (p !== null) { names.push(p); return bare(p); }
      return mapExprChildren(e, sub);
    }
    case "assign": {
      const target = e.target.k === "member" ? keepMember(e.target) : e.target;
      const value = sub(e.value);
      return target === e.target && value === e.value ? e : { ...e, target, value };
    }
    case "unary":
      if (e.op === "delete ") { const arg = keepMember(e.arg); return arg === e.arg ? e : { ...e, arg }; }
      return mapExprChildren(e, sub);
    case "cond":
      return e.incdec !== undefined ? e : mapExprChildren(e, sub);
    case "call":
    case "optcall": {
      const c = e.callee;
      // `(0, G.p)(...)` already calls with `this` undefined: a bare callee does too.
      if (c.k === "seq" && c.exprs.length === 2 && c.exprs[0]!.k === "lit") {
        const p = f(c.exprs[1]!);
        if (p !== null) { names.push(p); return { ...e, callee: bare(p), args: e.args.map(sub) }; }
      }
      // `G.p(...)` is a method call on the global object: keep the member.
      const callee = c.k === "member" || c.k === "optmember" ? keepMember(c) : sub(c);
      const args = e.args.map(sub);
      return callee === e.callee && args.every((a, k) => a === e.args[k]) ? e : { ...e, callee, args };
    }
    case "tagged": {
      const tag = e.tag.k === "member" ? keepMember(e.tag) : sub(e.tag);
      const quasi = sub(e.quasi);
      return tag === e.tag && quasi === e.quasi ? e : { ...e, tag, quasi };
    }
    default:
      return mapExprChildren(e, sub);
  }
}

/** Folds `list[i]`'s own (non-list) expressions: the value of an `expr` /
 *  `init` / `return` / `throw`, and an `if` test (evaluated once on entry).
 *  Returns null when nothing folds. */
export function foldStmt(list: readonly Stmt[], fnBody: readonly Stmt[], i: number, env: GlobalVarEnv): { readonly stmt: Stmt; readonly names: readonly string[] } | null {
  if (hasDirectEval(fnBody)) return null;
  const s = list[i]!;
  const names: string[] = [];
  const f = (x: Expr): string | null => foldableName(x, fnBody, list, i, env);
  let out: Stmt;
  switch (s.k) {
    case "expr": out = { ...s, expr: foldExpr(s.expr, f, names) }; break;
    case "init": out = { ...s, value: foldExpr(s.value, f, names) }; break;
    case "return": if (s.arg === null) return null; out = { ...s, arg: foldExpr(s.arg, f, names) }; break;
    case "throw": out = { ...s, arg: foldExpr(s.arg, f, names) }; break;
    case "if": out = { ...s, test: foldExpr(s.test, f, names) }; break;
    default: return null;
  }
  return names.length === 0 ? null : { stmt: out, names };
}

const evalMemo = new WeakMap<readonly Stmt[], boolean>();

/** A direct `eval(...)` in the function's own frame (nested functions have
 *  their own var scope). A sloppy direct eval may declare a local `p` in a
 *  JS engine, which a bare `p` would then read (A2); Hermes does not, but
 *  the fold is refused for the whole function. */
export function hasDirectEval(fnBody: readonly Stmt[]): boolean {
  let r = evalMemo.get(fnBody);
  if (r === undefined) {
    let found = false;
    walkFrame(fnBody, { expr: (e) => { if ((e.k === "call" || e.k === "optcall") && e.callee.k === "ident" && e.callee.name === "eval") found = true; } });
    evalMemo.set(fnBody, (r = found));
  }
  return r;
}

export function classifyList(list: readonly Stmt[], fnBody: readonly Stmt[], env: GlobalVarEnv): GlobalVarSite | null {
  if (hasDirectEval(fnBody)) return null;
  for (let i = 0; i < list.length; i++) {
    const r = foldStmt(list, fnBody, i, env);
    if (r !== null) return { index: i, names: r.names };
  }
  return null;
}

export function match(list: readonly Stmt[], ctx: PassContext): GlobalVarMatch | null {
  const env = envOf(ctx);
  if (env === null) return null;
  const site = classifyList(list, ctx.fnBody ?? list, env);
  return site === null ? null : { root: list, nodes: [list], data: site, at: { functionIndex: ctx.functionIndex, offset: 0 } };
}

export function rewrite(m: GlobalVarMatch, ctx: PassContext): readonly Stmt[] {
  const list = m.nodes[0]!;
  const r = foldStmt(list, ctx.fnBody ?? list, m.data.index, envOf(ctx)!)!;
  return list.map((s, k) => (k === m.data.index ? r.stmt : s));
}
