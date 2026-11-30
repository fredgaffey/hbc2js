import type { Stmt } from "../../structure/ir.ts";
import type { Pass } from "../types.ts";
import { check } from "./check.ts";
import { match } from "./match.ts";
import { rewrite } from "./rewrite.ts";

/**
 * Stage A, CF-preserving (docs/specs/passes/22-try-shape-try-clean.md
 * section 8): moves the statements trailing a `try`'s protected region out of
 * the lexical `try` when the handler cannot complete normally, so the
 * emitter's `__pc` guard (and with it the function's `__pc` tracking) is no
 * longer needed. Runs before `try-shape`, which then proves the remaining
 * guards redundant over the shorter body.
 */
export const tryTail: Pass<Stmt, number> = {
  name: "try-tail",
  stage: "A",
  targets: ["610-try-tail-overreach"],
  catalogue: [11],
  after: ["finally-dedup"],
  before: ["try-shape"],
  match,
  rewrite,
  check,
};
