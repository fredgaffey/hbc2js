import type { Stmt } from "../ast.ts";
import type { Pass } from "../types.ts";
import { check } from "../call-shape/check.ts";
import { match } from "../call-shape/match.ts";
import type { CallShapeSite } from "../call-shape/match.ts";
import { rewrite } from "../call-shape/rewrite.ts";

/** Stage-B rerun of `call-shape` (spec 04 §4 R3k) after `reg-split`. The
 *  R3a/R3f/R3h undefined-receiver proof is a census of every write of the
 *  `this` register's *name* in the frame; before `reg-split` one register
 *  name spans every live range hermesc packed into it, so a register that
 *  holds `undefined` at every call but scratch values elsewhere refuses
 *  `unproven-this`. After the split each live range has its own name and the
 *  same census (unchanged, still sound: it reads every write of the name)
 *  proves it. Same match/rewrite/check — no new rule. */
export const callShapeLate: Pass<readonly Stmt[], CallShapeSite> = {
  name: "call-shape-late",
  stage: "B",
  targets: ["660-call-shape-late"],
  catalogue: ["R3"],
  sameFrame: true,
  after: ["call-shape", "reg-split"],
  before: ["web-dead-store", "var-naming"],
  match,
  rewrite,
  check,
};
