import type { Stmt } from "../ast.ts";
import type { DeadStoreAnalysis as Analysis } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/**
 * Stage B deleting rung (docs/specs/passes/35-web-dead-store.md, catalogue
 * R19): after `reg-split` has given every register web its own name, delete
 * an effect-free store (literal, or the prelude `__hbc_HermesInternal` shim
 * and its members) to a name read nowhere in the frame — the callee spill
 * and chunk loads `template-literal` leaves when the frame reuses the
 * register, which R18's whole-register test cannot prove dead. Before
 * `var-naming`, so no readable name is spent on a deleted store.
 */
export const webDeadStore: Pass<readonly Stmt[], Analysis> = {
  name: "web-dead-store",
  stage: "B",
  targets: ["640-template-dead-spill-reused-reg"],
  catalogue: ["R19"],
  after: ["expr-rebuild", "template-literal", "hermes-internal-dead-store", "reg-split"],
  before: ["var-naming"],
  match,
  rewrite,
  check,
};
