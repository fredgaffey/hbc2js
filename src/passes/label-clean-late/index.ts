import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import type { LateSite } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/** Stage-B rerun of label-clean's L1/L2 (catalogue row R8, spec 06 §9):
 *  unwraps a labelled block whose label a stage-B rung left unused, or used
 *  only by tail `break`s. Last of D23's structure-recovery block — every
 *  structure rung before it may delete label uses — and before every
 *  renaming rung, which never changes label uses. */
export const labelCleanLate: Pass<readonly Stmt[], LateSite> = {
  name: "label-clean-late",
  stage: "B",
  targets: ["650-label-clean-late"],
  catalogue: ["R8"],
  after: ["optional-chain", "destructure", "switch-chain", "babel-async", "array-literal", "try-clean", "jsx-recover", "object-literal-arg"],
  before: ["fn-naming", "closure-inline", "reg-split", "var-naming"],
  match,
  rewrite,
  check,
};
