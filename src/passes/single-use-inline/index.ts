import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match, rewrite } from "./match.ts";
import type { SingleUseGroup } from "./match.ts";

/**
 * Stage B, spec 24 section 14 (design single-use-register-inliner): a
 * constructor register store read exactly once by a later statement of the
 * same list is folded into that read when the move is unobservable (C1-C5).
 *
 * **Ordering.** After `call-shape` (a plain `rX(...)` callee is a proven
 * `this = undefined` call), `inline-new` (1813's `new rX()`),
 * `private-fields` and `global-var-read` (whose bare global names make the
 * value closed); before `public-fields`, whose L3 lifts the result, and
 * before every renaming rung (it reads register identity).
 *
 * **Scope.** v1 rewrites class constructor bodies only (versions 98/99,
 * layout E: the only versions with class syntax).
 */
export const singleUseInline: Pass<readonly Stmt[], SingleUseGroup> = {
  name: "single-use-inline",
  stage: "B",
  targets: ["1813-public-field-decl-ctor-local-method"],
  catalogue: [20],
  after: ["call-shape", "inline-new", "private-fields", "global-var-read"],
  before: ["public-fields", "method-read", "jsx-recover", "object-literal-arg", "fn-naming", "reg-split", "var-naming"],
  versions: (hbcVersion, layoutClass) => hbcVersion >= 98 && layoutClass === "E",
  match,
  rewrite,
  check,
};
