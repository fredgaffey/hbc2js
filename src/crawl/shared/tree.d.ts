// Types for tree.js (plain JS shared with the Hermes prelude). Load with loadShared("tree").
export type Arch = "paper" | "fabric";

/** A node of a committed-tree snapshot. `handle` is the Fabric instanceHandle (null on Paper). */
export interface TreeNode {
  tag: number;
  viewName: string;
  props: Record<string, unknown>;
  handle: unknown;
  children: TreeNode[];
}
/** A Fabric host node record, as returned to the renderer by createNode / clone*. */
export interface HostNode extends TreeNode {
  __hbcNode: number;
  children: HostNode[];
}
export interface CanonNode {
  tag: number;
  viewName: string;
  props: Record<string, unknown>;
  children: CanonNode[];
}
/** `ui.op` normal form. */
export interface NormOp {
  op: string;
  [k: string]: unknown;
}
/** One op of a JSON op list; an argument {"ref": k} stands for the value op k returned. */
export interface JsonOp {
  op: string;
  args: unknown[];
}
export interface OpModel {
  readonly arch: Arch;
  readonly ops: NormOp[];
  /** value returned by each op, index-aligned with `ops` */
  readonly results: any[];
  eventHandler: unknown;
  apply(op: string, args: readonly unknown[]): unknown;
  /** Snapshot of the committed tree of `rootTag` (default: the first committed root), or null. */
  committed(rootTag?: number): TreeNode | null;
  committedRoots(): number[];
  /** Canonical tag, or null if the tag has not appeared in the op stream. */
  canon(tag: number): number | null;
  canonTree(tree: TreeNode): CanonNode;
}
export interface TreeApi {
  readonly ROOT_VIEW: string;
  createModel(arch: Arch): OpModel;
  replay(arch: Arch, ops: readonly JsonOp[]): OpModel;
  normValue(v: unknown, model?: OpModel): unknown;
  mergeProps(base: Record<string, unknown> | null, update: unknown): Record<string, unknown>;
}
