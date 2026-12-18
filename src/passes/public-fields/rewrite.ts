// public-fields writer -- a pure function of `before` and the module (the
// same `foldAll` the matcher ran), so the checker can re-derive it.
import type { Stmt } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";
import type { PublicFieldsGroup } from "./match.ts";
import { envOf, foldAll } from "./match.ts";

export function rewrite(m: Match<readonly Stmt[], PublicFieldsGroup>, ctx: PassContext): readonly Stmt[] {
  return foldAll(m.nodes[0]!, envOf(ctx)).after;
}
