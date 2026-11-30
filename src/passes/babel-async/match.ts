// docs/specs/passes/34-babel-async-helper.md section 3.1 -- the site is the
// function body (F1) holding a call `(0, _eE_S.default)(function* ...)` whose
// env slot the framework proved holds Babel's asyncToGenerator.
import type { Expr, Stmt } from "../ast.ts";
import { identUses, isRegisterName, stmtLists, stmtRegisterUses, walk } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";

type Call = Expr & { readonly k: "call" };
type Func = Expr & { readonly k: "func" };

export interface BabelAsyncSite {
  readonly call: Call;
  readonly gen: Func;
}

const SLOT = /^_e(\d+)_(\d+)$/;

/** `_eE_S.default` / `_eE_S["default"]`, optionally as `(0, ...)`: the env
 *  slot it reads, or null. The helper never reads `this` (spec 34 section
 *  1.2, F2 has no `this` event), so the receiver form does not matter. */
export function helperSlot(callee: Expr): { readonly env: number; readonly slot: number } | null {
  let m = callee;
  if (m.k === "seq" && m.exprs.length === 2 && m.exprs[0]!.k === "lit" && m.exprs[0]!.text === "0") m = m.exprs[1]!;
  if (m.k !== "member" || m.obj.k !== "ident") return null;
  const prop = m.prop;
  const isDefault = m.computed ? prop.k === "lit" && (prop.text === '"default"' || prop.text === "'default'") : prop.k === "ident" && prop.name === "default";
  if (!isDefault) return null;
  const s = SLOT.exec(m.obj.name);
  return s === null ? null : { env: Number(s[1]), slot: Number(s[2]) };
}

/** Why the generator argument cannot be read as an async body, or null.
 *  R-B3: a `yield*` (Babel's transform never emits one into an async body);
 *  R-B6: a bare `yield` (kept out so the checker's re-derivation is exact);
 *  R-B4: a nested generator (its yields are its own, and the yield->await
 *  map below is deliberately not frame-aware); R-B5: an `await` already. */
export function genRefusal(gen: Func): string | null {
  let why: string | null = null;
  walk(gen.body, {
    expr: (e) => {
      if (why !== null) return;
      if (e.k === "yield" && e.delegate) why = "yield-delegate";
      else if (e.k === "yield" && e.arg === null) why = "bare-yield";
      else if (e.k === "func" && e.generator === true) why = "nested-generator";
      else if (e.k === "await") why = "await-present";
    },
    stmt: (s) => {
      if (why === null && s.k === "func" && s.generator === true) why = "nested-generator";
    },
  });
  return why;
}

/** The one statement shape a register copy may have: `R = X` / `let R = X`. */
function copyOf(s: Stmt, reg: string): Expr | null {
  if (s.k === "init" && s.name === reg) return s.value;
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg) return s.expr.value;
  return null;
}

/** The value register `reg` holds when `list[at]` starts: the nearest
 *  earlier statement of the same list that writes it must be exactly a copy
 *  `reg = X` (registers are frame-local, so writes inside nested closures do
 *  not count; any other write in between, even a conditional one inside an
 *  `if`/`try`, refuses). Statements of one list run in order, so that copy
 *  ran, and nothing rewrote `reg`, before `list[at]`. Null when unknown. */
function reachingCopy(frame: readonly Stmt[], list: readonly Stmt[], at: number, reg: string): { readonly value: Expr; readonly at: number } | null {
  // A frame whose own passes already ran (a nested function, renamed by
  // var-naming/reg-split) holds `let list = ...` locals: those are followed
  // into closures, so one must be written exactly once in the whole frame
  // and never mentioned by a closure (no closure can rewrite it).
  const reg0 = isRegisterName(reg);
  if (!reg0) {
    const all = identUses(frame, reg);
    if (all.writes !== 1 || all.nested !== 0) return null;
  }
  const usesOf = (s: Stmt) => (reg0 ? stmtRegisterUses(s).get(reg) : identUses([s], reg));
  for (let j = at - 1; j >= 0; j--) {
    const u = usesOf(list[j]!);
    if (u === undefined || (u.writes === 0 && u.nested === 0)) continue;
    const v = copyOf(list[j]!, reg);
    if (v === null || u.writes !== 1 || u.reads !== 0 || u.nested !== 0) return null;
    return { value: v, at: j };
  }
  return null;
}

const isDefaultProp = (m: Expr & { readonly k: "member" }): boolean =>
  m.computed ? m.prop.k === "lit" && (m.prop.text === '"default"' || m.prop.text === "'default'") : m.prop.k === "ident" && m.prop.name === "default";

/** Spec 34 section 3.1 register callee: the callee is a register `R` whose
 *  reaching copy is `_eE_S.default` (or `Q.default` with `Q` a reaching copy
 *  of `_eE_S`), or it is `R.default` / `(0, R.default)` with `R` a reaching
 *  copy of `_eE_S`. `list[at]` is the statement holding the call. */
export function registerHelperSlot(callee: Expr, frame: readonly Stmt[], list: readonly Stmt[], at: number): { readonly env: number; readonly slot: number } | null {
  const slotOfIdent = (e: Expr): { env: number; slot: number } | null => {
    if (e.k !== "ident") return null;
    const s = SLOT.exec(e.name);
    return s === null ? null : { env: Number(s[1]), slot: Number(s[2]) };
  };
  const regSlot = (reg: string, from: number): { env: number; slot: number } | null => {
    const c = reachingCopy(frame, list, from, reg);
    return c === null ? null : slotOfIdent(c.value);
  };
  let m = callee;
  if (m.k === "seq" && m.exprs.length === 2 && m.exprs[0]!.k === "lit" && m.exprs[0]!.text === "0") m = m.exprs[1]!;
  if (m.k === "member" && isDefaultProp(m) && m.obj.k === "ident" && !SLOT.test(m.obj.name)) return regSlot(m.obj.name, at);
  if (m !== callee || m.k !== "ident" || SLOT.test(m.name)) return null;
  const c = reachingCopy(frame, list, at, m.name);
  if (c === null || c.value.k !== "member" || !isDefaultProp(c.value) || c.value.obj.k !== "ident") return null;
  return slotOfIdent(c.value.obj) ?? regSlot(c.value.obj.name, c.at);
}

/** The call `call` as the whole value of `s` -- `call;`, `T = call;`,
 *  `let R = call;` or `return call;` -- so that nothing else in `s` runs
 *  before the callee is read. */
export function holdsCall(s: Stmt, call: Expr): boolean {
  if (s.k === "expr") return s.expr === call || (s.expr.k === "assign" && s.expr.value === call && (s.expr.target.k === "ident" || (s.expr.target.k === "member" && s.expr.target.obj.k === "ident" && (s.expr.target.prop.k === "lit" || !s.expr.target.computed))));
  if (s.k === "init") return s.value === call;
  if (s.k === "return") return s.arg === call;
  return false;
}

/** Every function body under `body`, itself first: the frames the
 *  matcher's walk can reach (it descends into nested functions, whose
 *  generator arguments are recovered in this outer run). */
export function frameBodies(body: readonly Stmt[]): readonly (readonly Stmt[])[] {
  const out: (readonly Stmt[])[] = [body];
  walk(body, { stmt: (s) => { if (s.k === "func") out.push(s.body); }, expr: (e) => { if (e.k === "func") out.push(e.body); } });
  return out;
}

/** Where `call` sits as a whole statement value, in the lists of the one
 *  frame (function body, nested closures excluded) that holds it. */
function siteOf(fnBody: readonly Stmt[], call: Expr): { readonly frame: readonly Stmt[]; readonly list: readonly Stmt[]; readonly at: number } | null {
  for (const f of frameBodies(fnBody)) {
    for (const l of stmtLists(f)) {
      const at = l.findIndex((s) => holdsCall(s, call));
      if (at >= 0) return { frame: f, list: l, at };
    }
  }
  return null;
}

export function match(list: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], BabelAsyncSite> | null {
  if (ctx.fnBody === undefined || list !== ctx.fnBody) return null;
  let found: BabelAsyncSite | null = null;
  walk(list, {
    expr: (e) => {
      if (found !== null || e.k !== "call" || e.args.length !== 1) return;
      const gen = e.args[0]!;
      if (gen.k !== "func" || gen.generator !== true || gen.async === true) return;
      let slot = helperSlot(e.callee);
      if (slot === null && (e.callee.k === "ident" || e.callee.k === "seq" || e.callee.k === "member")) {
        const site = siteOf(list, e);
        if (site !== null) slot = registerHelperSlot(e.callee, site.frame, site.list, site.at);
      }
      if (slot === null) return;
      // R-B1: the slot is not proved to be Babel's driver.
      if (ctx.module?.babelAsyncSlot?.(slot.env, slot.slot) !== true) return void ctx.refuse?.(e, "helper-unproved");
      const why = genRefusal(gen);
      if (why !== null) return void ctx.refuse?.(e, why);
      found = { call: e, gen };
    },
  });
  if (found === null) return null;
  return { root: list, nodes: [list], data: found, at: { functionIndex: ctx.functionIndex, offset: 0 } };
}
