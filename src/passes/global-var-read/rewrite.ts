// global-var-read rewrite: replace the matched statement with its fold
// (match.ts `foldStmt`; D12a layout, gvr-fix-1221).
import type { Stmt } from "../ast.ts";
import type { PassContext } from "../types.ts";
import { envOf, foldStmt } from "./match.ts";
import type { GlobalVarMatch } from "./match.ts";

export function rewrite(m: GlobalVarMatch, ctx: PassContext): readonly Stmt[] {
  const list = m.nodes[0]!;
  const r = foldStmt(list, ctx.fnBody ?? list, m.data.index, envOf(ctx)!)!;
  return list.map((s, k) => (k === m.data.index ? r.stmt : s));
}
