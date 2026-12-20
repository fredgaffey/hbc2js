// Test helper: build a Paper committed tree from a nested spec (no react tags in the spec).
import { loadShared } from "../../../src/crawl/shared/load.ts";
import type { TreeApi, TreeNode, JsonOp } from "../../../src/crawl/shared/tree.js";

export const T = loadShared<TreeApi>("tree");
export type Spec = [viewName: string, props: Record<string, unknown>, children?: Spec[]];

export function paperTree(top: Spec[]): TreeNode {
  const ops: JsonOp[] = [];
  let next = 3; // react tags: root 1, then 3, 5, ... (allocation-dependent on purpose)
  const build = (s: Spec): number => {
    const tag = next;
    next += 2;
    ops.push({ op: "createView", args: [tag, s[0], 1, s[1]] });
    const kids = (s[2] ?? []).map(build);
    if (kids.length) ops.push({ op: "setChildren", args: [tag, kids] });
    return tag;
  };
  const roots = top.map(build);
  ops.push({ op: "setChildren", args: [1, roots] });
  return T.replay("paper", ops).committed()!;
}
