// docs/specs/passes/34-babel-async-helper.md section 3.1 -- the site is the
// function body (F1) holding a call `(0, _eE_S.default)(function* ...)` whose
// env slot the framework proved holds Babel's asyncToGenerator.
import type { Expr, Stmt } from "../ast.ts";
import { walk } from "../ast.ts";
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

export function match(list: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], BabelAsyncSite> | null {
  if (ctx.fnBody === undefined || list !== ctx.fnBody) return null;
  let found: BabelAsyncSite | null = null;
  walk(list, {
    expr: (e) => {
      if (found !== null || e.k !== "call" || e.args.length !== 1) return;
      const gen = e.args[0]!;
      if (gen.k !== "func" || gen.generator !== true || gen.async === true) return;
      const slot = helperSlot(e.callee);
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
