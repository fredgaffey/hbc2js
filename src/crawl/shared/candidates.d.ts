// Types for candidates.js. Load with loadShared("candidates").
import type { TreeNode } from "./tree.js";
export type CandidateKind = "tap" | "input" | "toggle" | "scroll";
export type CandidateSource = "fiber" | "op-props" | "leaf";
export interface Candidate {
  kind: CandidateKind;
  source: CandidateSource;
  node: TreeNode;
  /** [viewName, index among siblings] from below the root */
  path: [string, number][];
}
export interface CandidatesApi {
  readonly LEAF_CAP: number;
  fiberProps(node: TreeNode): Record<string, unknown> | null;
  classify(node: TreeNode): { kind: CandidateKind; source: CandidateSource } | null;
  find(tree: TreeNode, opts?: { leafCap?: number }): Candidate[];
}
