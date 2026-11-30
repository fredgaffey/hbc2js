import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import type { ChainSite } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/** S2 of docs/specs/passes/10-switch-raise.md (catalogue row 6): the
 *  `JStrictEqual` compare chain hermesc emits for a sparse, small or string
 *  `switch`, raised back to a `switch` on the emitted AST (section 4a). Stage
 *  B rather than stage A because the chain's spine blocks carry conditional
 *  jumps, which verify.ts P5 ties to `if` nodes (the F13 problem); after
 *  `expr-rebuild` the spine is plain `if (K === d)` statements and the raise
 *  is a source-level rewrite whose meaning `check.ts` re-derives by path
 *  execution. Registered after the yield/async rungs (a `__state` dispatcher
 *  is never a chain this rung takes) and before every renaming rung. */
export const switchChain: Pass<readonly Stmt[], ChainSite> = {
  name: "switch-chain",
  stage: "B",
  targets: ["09-switch-fallthrough", "10-switch-no-fallthrough", "540-switch-compare-chain"],
  catalogue: [6],
  after: ["expr-rebuild", "value-join", "yield-recovery", "yield-loop", "async-recovery"],
  before: ["fn-naming", "reg-split", "var-naming"],
  match,
  rewrite,
  check,
};
