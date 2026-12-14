// destructure site types (moved verbatim from match.ts, slice M1 of the
// ast/match/lower split design). Type-only: no runtime code.
import type { Expr, Stmt } from "../ast.ts";
import type { Match } from "../types.ts";

export type RefuseReason = "broken-threading" | "not-undefined-guard" | "non-register-target" | "default-reads-body-state" | "label-escape" | "pc-tracked-region" | "state-escapes" | "close-shape" | "source-clobbered" | "rest-exclusion-shape" | "plain-reads-only";

export interface ArrayElement {
  /** Present iff this is a hole (§2.3, BUGS.md 2026-09-02) — an elided
   *  position (`[a, , c]`'s middle slot): the iterator was still advanced
   *  (an observable step happened) but nothing was ever bound to it, and
   *  `target`/`init` are absent. */
  readonly hole?: true;
  readonly target?: string; // absent iff `hole`
  readonly init?: Expr; // §2.2: a per-element default, direct-commit only
  /** §2.4/§8.1: the trailing `...target` rest element. */
  readonly rest?: true;
}

export interface ArrayPatternSite {
  readonly kind: "array";
  readonly startIndex: number;
  /** Index one past the last consumed statement (the close block, if any). */
  readonly endIndex: number;
  readonly source: Expr;
  readonly elements: readonly ArrayElement[];
  readonly rIter: string;
  readonly rNextFn: string;
  /** Sweep 2026-11-29 `:copy` sentinel: undefined-sentinel registers whose
   *  only write (hermesc's `LoadConstUndefined`, hoisted into the run) the
   *  rewrite deletes although code outside the run still reads them. The
   *  writer re-emits `u = undefined` for each, just before the pattern. */
  readonly restore: readonly string[];
  /** §8.7: stage registers a header copied into a captured slot (`_e0_0 =
   *  r7`) and that code after the run still reads. The slot is written
   *  nowhere else in the function, so the writer re-emits `r7 = _e0_0` just
   *  after the pattern. Absent when empty. */
  readonly copies?: readonly StageCopy[];
  /** §8.3: statements the anchor block ran before `__hbc_iterBegin`
   *  (unrelated loads, TDZ checks) — peeled out of the label verbatim; the
   *  writer re-emits them, in order, before the pattern. */
  readonly lead?: readonly Stmt[];
  /** §8.11: the run's tries share the close tail after the labelled block
   *  at this index of the matched list; indices above are into
   *  `inlineSharedTail(list, shared).list`, which the writer rewrites. */
  readonly shared?: number;
}

export interface StageCopy { readonly reg: string; readonly from: string }

export interface ObjectPropSite {
  readonly key: string;
  readonly target: string;
  readonly init?: Expr;
}
export interface ObjectRestSite {
  readonly excludedKeys: readonly string[];
  readonly target: string;
}
export interface ObjectPatternSite {
  readonly kind: "object";
  readonly startIndex: number;
  readonly endIndex: number;
  readonly source: Expr;
  readonly props: readonly ObjectPropSite[];
  readonly rest: ObjectRestSite | null;
}

export type DestructureSite = ArrayPatternSite | ObjectPatternSite;
export type DestructureMatch = Match<readonly Stmt[], DestructureSite>;
