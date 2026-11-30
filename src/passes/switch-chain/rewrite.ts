// switch-chain writer -- the matcher already built the replacement list.
import type { Stmt } from "../ast.ts";
import type { ChainMatch } from "./match.ts";

export function rewrite(m: ChainMatch): readonly Stmt[] {
  return m.data.after;
}
