// single-use-inline rewrite: apply every fold `match` found (match.ts `foldAll`;
// D12a layout, gvr-fix-1221).
import type { Stmt } from "../ast.ts";
import type { Match } from "../types.ts";
import { foldAll } from "./match.ts";
import type { SingleUseGroup } from "./match.ts";

export function rewrite(m: Match<readonly Stmt[], SingleUseGroup>): readonly Stmt[] {
  return foldAll(m.nodes[0]!).after;
}
