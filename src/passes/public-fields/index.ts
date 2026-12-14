import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import type { PublicFieldsGroup } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/**
 * Stage B, spec 24 section 13 (design: parked-followups Item 1): a base
 * class's `NewObjectWithBufferAndParent` seed, which `ctor-this` prints as
 * `Object.defineProperties(this, Object.getOwnPropertyDescriptors({...}))`,
 * becomes the public field declarations it was compiled from; the
 * placeholder stores that open the constructor become those fields'
 * initialisers when moving them is unobservable (L2-L5).
 *
 * **Ordering.** After `ctor-this` (it reads the seed statement), after
 * `inline-new` (which compares an inlined construction against that same
 * statement) and after `private-fields` (which prepends its `#x` members: run
 * first, a lifted `#t = g()` could land ahead of a lifted `first = f()` and
 * swap their order); before `fn-naming` and the renaming block (L3 reads
 * constructor register identity, L5 reads bytecode function names).
 *
 * **Versions.** 98 and 99, layout E: the only versions with class syntax.
 */
export const publicFields: Pass<readonly Stmt[], PublicFieldsGroup> = {
  name: "public-fields",
  stage: "B",
  targets: ["32-class-basic", "1045-class-field-seed-define"],
  catalogue: [20],
  after: ["ctor-this", "inline-new", "private-fields"],
  before: ["fn-naming", "reg-split", "var-naming"],
  versions: (hbcVersion, layoutClass) => hbcVersion >= 98 && layoutClass === "E",
  match,
  rewrite,
  check,
};
