// docs/specs/passes/01-framework-fixes.md F8 — framework for stage B (the JS
// AST, `src/emit/ast.ts`'s `Stmt`/`Expr`), exactly as `tree.ts` is framework
// for stage A. May import `src/emit/ast.ts` and `src/emit/print.ts`; a rung
// itself never may (D12a) — anything a rung needs from the emitter belongs
// here, copied or wrapped, same rule `tree.ts` follows for stage A.
//
// Since split slice A4 this file is re-exports only (design
// split-ast-match-lower R2, pinned in tests/gate/arch/module-layers.test.ts):
// every declaration lives in a ./ast-*.ts module; F1's stage-B driver is
// ./ast-driver.ts.

// F8 gap (spec `docs/specs/passes/02-expr-rebuild.md`): a stage-B rung's
// `match`/`rewrite`/`check` signatures need to *name* `Stmt`/`Expr`, and
// `../../emit/ast.ts` is not on D12a's allowlist — only `../ast.ts` (this
// file) is. Without this re-export no stage-B rung could be typed at all.
export type { Expr, Param, Pattern, PatternElement, Stmt } from "../emit/ast.ts";
export { isNewObjectParentOf, p } from "../emit/ast.ts";
// Statement shape (one per-kind table of child lists and heads; review 2026-12-13 candidate 1).
export { childLists, childSlots, labelUses, mapChildLists } from "../emit/stmt-shape.ts";
export type { Slot, SlotField } from "../emit/stmt-shape.ts";

// docs/specs/passes/05-fn-naming.md §6 obligation 3 ("printing `before`, and
// printing `after` with the rename undone, is byte-identical — implement
// literally: `printProgram(before) === printProgram(renameIdent(after, to,
// from))`") needs `printProgram` itself, same D12a gap as the type re-export
// above: `../../emit/print.ts` is not on the allowlist, only this file is.
export { printProgram } from "../emit/print.ts";
export type { JsxAttr, JsxChild, JsxFactory } from "../emit/ast.ts";
export { jsxToCall } from "../emit/ast.ts";
export type { ClassMember } from "../emit/ast.ts";
// The traversal, list-structure and uses/liveness layer lives in ./ast-children.ts,
// ./ast-walk.ts, ./ast-sites.ts, ./ast-uses.ts and ./ast-defuse.ts (they import
// nothing from this file); the facade re-exports its public names.
export { classDefinitionParts, classParts, exprChildren, jsxParts, mapExprChildren, propParts, renderComputedKey, walkPattern } from "./ast-children.ts";
export { mapExpr, mapPattern, mapStmts, walk } from "./ast-walk.ts";
export { continuationAfter, enclosingResumeBody, handlerEndsAbruptly, leavesEarly, sameFrameBody, spliceList, stmtLists } from "./ast-sites.ts";
export { _hasPendingSpliceWindowForTests, _setColdRegisterUsesProbeForTests, carryFnBodyFacts, identUses, identUsesMany, isRegisterName, noteRegisterUsesSplice, registerUses, registerUsesIfMemoised, stmtRegisterUses } from "./ast-uses.ts";
export { defUse, deletedStoreLive, droppedExceptionLiveWrite, exceptionLiveDeletion, exceptionLiveRegisters, liveOnEntry, newlyLiveOnEntry, storeLiveAfter } from "./ast-defuse.ts";
export type { Visitor } from "./ast-walk.ts";
export type { IdentUses } from "./ast-uses.ts";
export type { DefUse } from "./ast-defuse.ts";
// Leaf framework modules split out of this file (slice A3); the facade re-exports them.
export { collapseAnonWrappers, EMITTED_INTRINSIC_NAMES, isHelperCall, isSafeIdentifier, nameOnlyExpr, unwrapNameOnly } from "./ast-names.ts";
export { classSiteAt, opcodeAt, originOf, withOrigin } from "./ast-provenance.ts";
export { declaredNames, isShadowed } from "./ast-scope.ts";
export type { ClassSite } from "./ast-provenance.ts";
export type { Origin } from "../emit/ast.ts";
export type { ObjectProp, SpreadProp } from "../emit/ast.ts";
export { analyzeWith, applyAnalysis, deadCallStores } from "./ast-dead-store.ts";
export type { DeadStoreAnalysis, StoreRecogniser } from "./ast-dead-store.ts";
export { walkFrame } from "./ast-frame.ts";
export { closedInitialiser, ctorLocals, seededDefine, seededDefineOf } from "./ast-ctor.ts";
export type { FrameVisitor } from "./ast-frame.ts";

// Framework modules split out of this file (slice A4); the facade re-exports them.
export { _parseBytesForTests, freeNames, identicalTree, jsonEqual, parses, parsesInContextOf } from "./ast-guard.ts";
export { isPure, hoistCrossesLiveThrow, isPureStmt, firstReadOrder, isEmitterReflectCallee, emitterDefineValue, effectSequence } from "./ast-effects.ts";
export type { Effect } from "./ast-effects.ts";
export { _expressionOnlyCheckDiffProbe, _setExpressionOnlyCheckDiffProbeForTests, expressionOnlyCheck } from "./ast-expr-check.ts";
export type { ExpressionOnlyOptions } from "./ast-expr-check.ts";
export { _nullCertStatsForTests, _resetNullCertStatsForTests, _setNullCertificatesForTests, _setNullCertRefusalSpyForTests, AST_PASS_WORK_DEFAULT, applyAstPasses } from "./ast-driver.ts";
export type { AstApplyResult, AstInterpose } from "./ast-driver.ts";

/** The linear one-statement form of `parses(after)` plus "no new free name"
 *  (spec 29 section 12), re-exported here because a rung reaches the
 *  framework only through this file (D12a). */
export { checkOneStatementRewrite } from "./scoped-check.ts";

// Register liveness module (landing LV1, src/passes/liveness.ts); rungs import it from here (D12a).
export { edit, liveAfter, regDeadAfter, regDeadAfterTail, regThrowLive, uses, type LiveViolation, type LiveViolationKind } from "./liveness.ts";
// Its test switches (setLivenessStrict, livenessStrayQueries, ...) are not rung API: tests import ./liveness.ts directly.
