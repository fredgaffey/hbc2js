// Types for state-hash.js. Load with loadShared("state-hash"); needs sha256 loaded first.
import type { TreeNode } from "./tree.js";
export interface StateHashApi {
  /** sha256 hex of the structure; ignores tags, text, style and scroll */
  stateHash(tree: TreeNode): string;
  /** like stateHash but includes text-prop values */
  contentHash(tree: TreeNode): string;
}
