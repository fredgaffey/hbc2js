// closure-inline writer: delete each accepted declaration and put the same
// function (a named function expression) in place of its one read. Nothing
// else moves.
import { mapStmts } from "../ast.ts";
import type { Expr, Stmt } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";
import type { ClosureInlineSite } from "./match.ts";
import { nameOnlyDecl } from "./match.ts";
import { collapseAnonWrappers, unwrapNameOnly } from "../ast.ts";

export function inlineAt(body: readonly Stmt[], site: ClosureInlineSite): readonly Stmt[] {
  const moving = new Set(site.names);
  const exprs = new Map<string, Expr>();
  const rest: Stmt[] = [];
  for (const s of body) {
    if (s.k === "func" && moving.has(s.name)) {
      exprs.set(s.name, {
        k: "func",
        name: s.name,
        params: s.params,
        body: s.body,
        ...(s.generator === true ? { generator: true as const } : {}),
        ...(s.async === true ? { async: true as const } : {}),
        ...(s.classCtor === true ? { classCtor: true as const } : {}),
      });
    } else if (s.k === "init" && moving.has(s.name) && nameOnlyDecl(s) !== null) {
      // fn-naming's `{ raw: function () {...} }.raw` (or `(0, function () {...})`
      // for the empty name) moves as written; read as
      // the value of a `raw:` property it collapses to the bare anonymous
      // function, which takes `.name` raw from the key (SetFunctionName).
      exprs.set(s.name, s.value);
    } else rest.push(s);
  }
  const placed = new Set<Expr>(exprs.values());
  const inlined = mapStmts(rest, (s) => s, (e) => {
    if (e.k === "ident") return exprs.get(e.name) ?? e;
    if (e.k !== "object" || !e.props.some((p) => !("k" in p) && placed.has(p.value))) return e;
    return {
      ...e,
      props: e.props.map((p) => {
        if ("k" in p || p.computed || !placed.has(p.value)) return p;
        const u = unwrapNameOnly(p.value);
        return u !== null && u.raw === p.key ? { ...p, value: u.fn } : p;
      }),
    };
  });
  // fn-naming's empty-name `(0, function () {...})` (fix1090-1214) read where
  // no context names a function (an argument, an array element, `o.k = ...`,
  // a `return`) is the bare anonymous function.
  return collapseAnonWrappers(inlined, placed);
}

export function rewrite(m: Match<readonly Stmt[], ClosureInlineSite>, _ctx: PassContext): readonly Stmt[] {
  return inlineAt(m.nodes[0]!, m.data);
}
