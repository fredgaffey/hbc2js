// docs/specs/07-pass-ladder.md §2 — the D12 framework contract (matcher + writer
// + checker). No pass exists yet (D11: the M4 baseline comes first); this file is
// what M5's passes implement against, and what src/structure/passes.ts drives.
import type { Diagnostic } from "../errors.ts";
import type { FunctionCfg, ModuleAnalysis } from "../cfg/types.ts";
import type { LayoutClass } from "../parse/types.ts";
import type { StructuredFunction } from "../structure/ir.ts";
import type { Stmt as AstStmt } from "../emit/ast.ts";
import type { ModuleView } from "./tree.ts";

/** Stage A operates on the structurer's tree IR; stage B on the JS AST. */
export type Stage = "A" | "B";

/** One ladder point the drivers report to `observe` (explicit-ladder H1):
 *  the input `before` is about to receive (`"<end>"`: the driver's result).
 *  Stage A hands the whole `StructuredFunction`, stage B the body list. Trees
 *  are immutable, so recording `tree` is free; `applied` is a copy. */
export interface RungObservation {
  readonly stage: Stage;
  readonly before: string;
  readonly functionIndex: number;
  readonly tree: StructuredFunction | readonly AstStmt[];
  readonly applied: readonly string[];
  /** Stage B only: the work budget already spent on this function. */
  readonly workSpent?: number;
}
export type LadderObserver = (p: RungObservation) => void;

export interface PassContext {
  readonly analysis: ModuleAnalysis;
  readonly functionIndex: number;
  readonly cfg: FunctionCfg;
  readonly hbcVersion: number;
  readonly layoutClass: LayoutClass;
  /** Passes already applied to this function, in order. */
  readonly applied: readonly string[];
  readonly diagnostic: (d: Diagnostic) => void;
  /**
   * Stage A only: the function the tree belongs to (labels, duplicated blocks,
   * the augmented graph) and a parent lookup for the *current* tree, so a
   * matcher can see the statement that precedes its node (for-header needs the
   * block that falls into a loop). Both are absent for stage B.
   */
  readonly structured?: StructuredFunction;
  readonly parentOf?: (node: unknown) => { readonly parent: unknown; readonly index: number } | null;
  /**
   * F6: a read-only whole-module view, built once per module. Present for
   * both stages. By convention (not enforced) only the naming rungs and
   * `jsx-recover` read it.
   */
  readonly module?: ModuleView;
  /**
   * F1: stage B only — the *current* whole function body, re-derived after
   * every accepted site, so a rung can ask a whole-function question
   * (liveness, free names) from one statement list.
   */
  readonly fnBody?: readonly AstStmt[];
  /**
   * F23-1 (docs/specs/passes/23-arguments-form-literal-forms.md section 2):
   * stage B only — the emitted parameter identifiers of the current function
   * (`a1…aN`, `src/emit/function.ts:265`) and whether the list is *simple*
   * (no rest, no default, no destructuring pattern — `src/emit/ast.ts`'s
   * `Param` has no pattern field, so "simple" here is exactly "no `init`,
   * no `rest`"). Populated wherever `fnBody` is. Absent is a refusal, never
   * a guess (R-A1).
   */
  readonly fnParams?: { readonly names: readonly string[]; readonly simple: boolean };
  /**
   * docs/specs/passes/25-yield-async-recovery.md §5 follow-up: a rung that
   * recognises a site but declines to rewrite it (a named refusal reason,
   * not a bare "did not match") reports it here instead of staying silent.
   * `node` is the concrete site the rung looked at (any object identity the
   * rung already has to hand — the driver dedupes by identity so a matcher
   * that is asked about the same unresolved site again, e.g. on a later
   * fixed-point iteration, does not inflate the count). The framework turns
   * the distinct (reason, node) pairs collected per pass per function into
   * one `W_PASS_REFUSED` diagnostic per reason after that pass's sites are
   * exhausted (`src/passes/driver.ts`, `src/passes/ast.ts`). Calling this is
   * the one side effect `match` is allowed: it never changes what `match`
   * returns, so it cannot affect a rewrite or the PL-08 fixed point.
   */
  readonly refuse?: (node: unknown, reason: string) => void;

  /**
   * F24-4 (docs/specs/passes/24-class-recover.md section 2): the bytecode's
   * own answer to "what is function `fnIdx` called, and what may it be
   * invoked as". `name` is the function-table name; `role` is
   * `FunctionHeader.prohibitInvoke` (`src/parse/functions.ts`) rendered the
   * way `src/disasm/print.ts` renders it -- `"ctor"` for a function that may
   * only be `new`-ed (a class constructor), `"nc"` for one that may only be
   * called (a method or accessor), `"plain"` for anything else. Absent is a
   * refusal, never a guess (spec 24 R-C2).
   */
  readonly functionMeta?: (fnIdx: number) => { readonly name: string; readonly role: "ctor" | "nc" | "plain" } | null;
}

export interface Match<TNode, TData = unknown> {
  readonly root: TNode;
  readonly nodes: readonly TNode[];
  readonly data: TData;
  readonly at: { readonly functionIndex: number; readonly offset: number };
}

export interface CheckResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/** A rung's version gate as data (`src/passes/ladder.ts`). Absent fields
 *  do not restrict. */
export interface VersionGate {
  readonly minHbc?: number;
  readonly maxHbc?: number;
  readonly layouts?: readonly LayoutClass[];
}

/** P-1 F2 (design/p1-f2-null-certificate.md): proof that a `null` from
 *  `match` still holds. Built by the pass, owned by the stage-B driver. */
export interface NullCertificate {
  /** Pure; never calls `ctx.refuse`. `true` only if `match(list, ctx)` would
   *  again return `null` AND make exactly the `ctx.refuse` calls it made when
   *  the certificate was issued (the driver records and replays those). May
   *  be conservative (`false` costs one re-match); must never be optimistic. */
  holds(ctx: PassContext): boolean;
}

export interface Pass<TNode = unknown, TData = unknown> {
  readonly name: string; // kebab-case, matches the directory
  readonly stage: Stage;
  readonly targets: readonly string[];
  /**
   * PL-06: the `docs/LOWERING-CATALOGUE.md` rows whose idiom this pass
   * recognises — a numbered `#` index row, or (spec
   * `docs/specs/passes/01-framework-fixes.md` F2) an `R`-prefixed readability
   * row for a rung that recognises no Hermes idiom at all.
   * tests/gate/passes/catalogue.test.ts reads the catalogue's status column
   * and fails if any row here is ⛔ or missing, for either kind of key.
   */
  readonly catalogue: readonly (number | string)[];
  /** Pure. Recognises one Hermes lowering idiom. MUST NOT mutate. */
  match(node: TNode, ctx: PassContext): Match<TNode, TData> | null;
  /** Pure. Emits the idiomatic form for exactly the captured shape. */
  rewrite(m: Match<TNode, TData>, ctx: PassContext): TNode;
  /** Local guard: entry/exit edges (stage A) or effect sequence (stage B). */
  check(before: TNode, after: TNode, ctx: PassContext): CheckResult;
  /** Derived (set by registry.ts from the rung's src/passes/ladder.ts
   *  entry, never on a pass object): ordering constraints `enabledPasses`
   *  validates at selection time. Likewise `rerunOf`, `gate`, `optIn`. */
  readonly after?: readonly string[];
  readonly before?: readonly string[];
  /**
   * D12a/D23 late rerun (docs/DECISIONS.md D12a note 2026-11-30): this entry
   * is the named registered pass re-applied later in the order, with the
   * same `match`/`rewrite`/`check` objects (identity, checked by
   * tests/gate/passes/imports.test.ts). It has no directory of its own; the
   * rerun pass's directory is the code. Written only via `rerun()` in
   * `src/passes/ladder.ts`.
   */
  readonly rerunOf?: string;
  /**
   * P-1 F2, stage B only (the stage-A driver ignores it): called by
   * `applyAstPasses` right after `match(list, ctx)` returned `null`, with the
   * same `list` and `ctx`. Returns a certificate for that null verdict, or
   * `undefined` (no memo). While it holds and `list` keeps its identity, the
   * driver skips the re-match and replays the recorded refusals. A rerun
   * entry inherits it through the registry's object spread. Must never be
   * optimistic. Soundness assumes stage-B Stmts and lists are never mutated
   * in place (list identity stands for every list-local input); a pass that
   * patches a node in place would leave certificates stale in silence.
   */
  nullCertificate?(list: TNode, ctx: PassContext): NullCertificate | undefined;
  /**
   * Stage B only (docs/specs/passes/00-LADDER.md "Resumable bodies"): this
   * rung has been audited as sound inside a `sameFrame` resume closure (the
   * v84/94/96 generator/async state machine, `src/emit/ast.ts`'s
   * `func.sameFrame`), so the driver also hands it the statement lists
   * inside that closure as sites, with `ctx.fnBody` still the whole enclosing
   * function. Every whole-function helper the rung uses must then treat the
   * closure body as part of this frame AND as re-entered on every resume
   * (a loop body whose entry has unknown register state). Absent: the
   * closure stays invisible to the rung, as before.
   */
  readonly sameFrame?: true;
  /**
   * F7 as data (src/passes/ladder.ts): the (version, layout) cells this rung
   * has been measured against. Derived: set only by registry.ts from the
   * rung's ladder entry; `filterByVersion` reads it via `gateAllows`.
   */
  readonly gate?: VersionGate;
  /**
   * D20 / docs/specs/passes/08-jsx-recovery.md §7: a rung that is registered
   * (ordered, catalogued, tested like any other) but **not** part of the
   * default pipeline — `enabledPasses` drops it unless `optIn` names it
   * (`--jsx`). The equivalence gate runs the default pipeline, so an opt-in
   * rung's output is never what the trace oracle executes.
   */
  readonly optIn?: boolean;
}

export interface AppliedRecord {
  readonly pass: string;
  readonly at: { readonly functionIndex: number; readonly offset: number };
}

export interface AbandonedRecord extends AppliedRecord {
  readonly reason: string;
}
