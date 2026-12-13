import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import type { ClosureNamingSite } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/** Gives an env slot `_eD_S` that holds exactly one named closure, stored
 *  once at the top of its owner, that closure's name in every function
 *  touching the slot -- ladder section 5.4, docs/LOWERING-CATALOGUE.md R5
 *  (its cross-function part), docs/specs/passes/38-closure-naming.md.
 *
 *  `after: ["fn-naming", "web-dead-store"]`: the evidence is a `func`
 *  declaration fn-naming has already named, and every rung that reads a
 *  slot by its `_eD_S` spelling (super-call's R-SC1, babel-async,
 *  call-shape(-late)'s this-free slots) has run. `before: ["var-naming"]`:
 *  var-naming's invented names are chosen with the slot's final name
 *  already in the owner frame, so it can never pick it. */
export const closureNaming: Pass<readonly Stmt[], ClosureNamingSite> = {
  name: "closure-naming",
  stage: "B",
  targets: ["860-closure-naming-decl-alias", "22-nested-closures-counters", "910-closure-naming-escape-call", "911-closure-naming-escape-refusals", "912-closure-naming-try-block", "970-closure-naming-hoisted-neighbour"],
  catalogue: ["R5"],
  after: ["fn-naming", "web-dead-store"],
  before: ["var-naming"],
  match,
  rewrite,
  check,
};
