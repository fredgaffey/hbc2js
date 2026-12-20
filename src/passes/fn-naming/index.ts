import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import type { FnNamingSite } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/** Rename a generated `_fnN` top-level binding (and every reference to it,
 *  including a recursive self-reference inside its own body) to a readable
 *  name recovered from the bytecode's own function-name table (an empty
 *  entry means `.name` is "": the function goes to the name-only class, its
 *  binding named from a sole `X.key = _fnN` write, sections 4a-4b)
 *  — docs/LOWERING-CATALOGUE.md row R4, docs/specs/passes/05-fn-naming.md.
 *  Stage B, pure alpha-renaming: no statement moves, no expression changes
 *  shape — the first rung of D23's renaming block (`registry.ts`), which
 *  runs after every structure-recovery rung including the opt-in
 *  `jsx-recover`.
 *
 *  `after: ["expr-rebuild", "global-access", "jsx-recover"]` (spec §7 +
 *  D23): the rename must see the free global names `global-access` exposes,
 *  or condition 4 ("captures-free-name") cannot protect them; `jsx-recover`
 *  is there so the stage boundary is enforced by `registry.ts`'s own
 *  validation, not just array position, even though `jsx-recover` is
 *  opt-in and usually filtered out (a dependency on a filtered-out pass is
 *  moot, per `enabledPasses`'s comment).
 *
 *  `before: ["class-recover"]` and "before `var-naming`" (spec §7) are
 *  deliberately **not** declared — the same reason `global-access/index.ts`
 *  and `call-shape/index.ts` omit their own forward-looking `before`s:
 *  neither rung is registered yet, and `registry.ts`'s `enabledPasses`
 *  validates every `after`/`before` name against the *actual* registry,
 *  throwing `E_PASS_ORDER` for a dependency on a pass that exists nowhere in
 *  it. When either lands, the ordering should be enforced from its own side.
 *
 *  **Correction (D23).** `class-recover`
 *  has landed and declares `before: ["fn-naming", "reg-split", "var-naming"]`
 *  — the opposite of the `after: ["fn-naming"]` this comment used to
 *  predict. D23 postdates that prediction: a structure-recovery rung runs
 *  while every register still carries its bytecode identity, and
 *  `class-recover` reads register identity twice over (it follows the
 *  class-creation destination registers through `Object.defineProperty`
 *  targets and resolves a register-held method key). It needs nothing from
 *  `fn-naming`: every member name comes from the install's key and the class
 *  name from the constructor's bytecode function name (F24-4). */
export const fnNaming: Pass<readonly Stmt[], FnNamingSite> = {
  name: "fn-naming",
  stage: "B",
  targets: ["19-var-hoisting", "21-iife-closures", "22-nested-closures-counters", "17-closure-loop-var"],
  catalogue: ["R4"],
  match,
  rewrite,
  check,
};
