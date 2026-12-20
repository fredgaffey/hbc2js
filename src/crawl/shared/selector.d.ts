// Types for selector.js. Load with loadShared("selector").
import type { TreeNode } from "./tree.js";
export interface Selector {
  path: [string, number][];
  testID?: string;
  role?: string;
  kind: string;
}
export type Resolution = { ok: true; node: TreeNode } | { ok: false; error: "target-unresolved" | "target-ambiguous" };
export interface SelectorApi {
  build(tree: TreeNode, node: TreeNode, kind: string): Selector | null;
  resolve(tree: TreeNode, sel: Selector): Resolution;
}
