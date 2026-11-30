// label-clean-late writer: replace the one labelled statement at
// `m.data.index` by its body (L2: minus its tail breaks). Nothing else moves.
import type { Stmt } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";
import { dropTailBreaks } from "./match.ts";
import type { LateSite } from "./match.ts";

export function rewrite(m: Match<readonly Stmt[], LateSite>, _ctx: PassContext): readonly Stmt[] {
  const list = m.nodes[0]!;
  const s = list[m.data.index]!;
  if (s.k !== "labeled") return list;
  const body = m.data.rule === "L2" ? dropTailBreaks(s.body, s.label).list : s.body;
  return [...list.slice(0, m.data.index), ...body, ...list.slice(m.data.index + 1)];
}
