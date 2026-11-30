// spec 26 section 3.3 -- the wrapper call becomes the generator itself as an
// `async function` expression, every one of its own `yield X` an `await X`.
import type { Expr, Stmt } from "../ast.ts";
import { mapExpr, mapStmts } from "../ast.ts";
import type { Match } from "../types.ts";
import type { BabelAsyncSite } from "./match.ts";

/** Safe without frame tracking only because match refused nested generators. */
export function asAsync(gen: Expr & { readonly k: "func" }): Expr {
  const body = mapStmts(gen.body, (s) => s, (e) => (e.k === "yield" && e.arg !== null && !e.delegate ? { k: "await", arg: e.arg } : e));
  const { generator: _g, ...rest } = gen;
  return { ...rest, async: true, body };
}

export function rewrite(m: Match<readonly Stmt[], BabelAsyncSite>): readonly Stmt[] {
  const { call, gen } = m.data;
  const repl = asAsync(gen);
  return mapStmts(m.root, (s) => s, (e) => (e === call ? repl : e));
}
// `mapExpr` is re-exported for the checker's independent walk.
export { mapExpr };
