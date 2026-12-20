// Types for layout.js. Load with loadShared("layout").
import type { TreeNode } from "./tree.js";
export interface Box { x: number; y: number; w: number; h: number }
export interface PageBox extends Box { pageX: number; pageY: number }
export interface LayoutApi {
  readonly BOX_W: number;
  readonly BOX_H: number;
  /** boxes in depth-first order (root = index 0) */
  boxes(tree: TreeNode): Box[];
  boxOf(tree: TreeNode, node: TreeNode): PageBox | null;
  center(box: Box): { x: number; y: number };
}
