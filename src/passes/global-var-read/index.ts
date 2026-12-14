import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match, rewrite } from "./match.ts";
import type { GlobalVarSite } from "./match.ts";

/** `globalThis.p` / `rG.p` (`GetById` on the global object) -> bare `p` for
 *  a name the module declares with `DeclareGlobalVar` (docs/specs/passes/
 *  03-global-access.md section 9). Stage B, after `call-shape` (a
 *  `(0, rG.p)(...)` callee must already be the plain call form, and a
 *  `Reflect.apply(rX, rG, ...)` method site is left to `method-read`) and
 *  after `private-fields`; before `single-use-inline`, which then sees an
 *  `ident` value and needs no `(0, ...)` callee wrapper, and before every
 *  renaming rung (they must see the new free name in their collision set). */
export const globalVarRead: Pass<readonly Stmt[], GlobalVarSite> = {
  name: "global-var-read",
  stage: "B",
  targets: ["1830-global-var-read-fold"],
  catalogue: ["R2"],
  sameFrame: true,
  after: ["global-access", "call-shape", "private-fields"],
  before: ["public-fields", "method-read", "fn-naming", "reg-split", "var-naming"],
  match,
  rewrite,
  check,
};
