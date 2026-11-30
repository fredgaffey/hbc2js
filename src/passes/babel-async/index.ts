import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import type { BabelAsyncSite } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/** Babel's `_asyncToGenerator(function* ...)` (through `@babel/runtime`)
 *  collapsed to the `async function` it was compiled from --
 *  docs/specs/passes/34-babel-async-helper.md. Catalogue row 19 is the
 *  async-function idiom; this is its Babel-runtime spelling, which reaches
 *  the bytecode as an ordinary call, so no new Hermes lowering is involved.
 *  The proof that the callee is Babel's driver is module-level
 *  (`ctx.module.babelAsyncSlot`); this rung only reads it.
 *
 *  `after: ["yield-recovery", "yield-loop"]`: the argument must already be a
 *  `function*`. Before `async-recovery` so the two async rungs never see
 *  each other's output half-done; before every renaming rung (D23) because
 *  the matcher reads `_e<env>_<slot>` names. */
export const babelAsync: Pass<readonly Stmt[], BabelAsyncSite> = {
  name: "babel-async",
  stage: "B",
  targets: ["580-babel-async-helper"],
  catalogue: [19],
  after: ["expr-rebuild", "global-access", "call-shape", "yield-recovery", "yield-loop"],
  before: ["async-recovery", "fn-naming", "reg-split", "var-naming"],
  match,
  rewrite,
  check,
};
