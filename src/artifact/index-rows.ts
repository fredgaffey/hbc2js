// src/artifact/index-rows.ts — §8 step 2 (docs/specs/16-project-db.md §2.4,
// §4.1): the same row builders `src/artifact/write.ts` uses to emit
// `index/*.jsonl`, orchestrated once so a second sink (the project DB's
// `ix_*` tables, `src/projdb/ix-write.ts`) can consume the exact same rows
// without re-deriving them. "the extractors are reused verbatim, only the
// sink changes" (§4.1 step 3) — this file IS that reuse point; it duplicates
// none of `write.ts`'s builder calls' logic, only the orchestration glue
// (which stays intentionally trivial so the two call sites cannot diverge in
// substance, only in what they do with the result).
import { existsSync, readFileSync } from "node:fs";
import type { ClassificationReport } from "../deps/classify.ts";
import type { SplitResult } from "../split/index.ts";
import { analyseForArtifact, buildFactoryInfo, buildFunctionsIndex, buildManifest, buildModulesIndex, buildRangesIndex, computeFnOwnership } from "./build.ts";
import { buildNativeIndex, resolveBridgeModuleIds } from "./native.ts";
import { buildSemanticIndexes } from "./semantic-walk.ts";
import { resolvePointsToCalls } from "./points-to.ts";
import { sha256Hex, type CallRow, type FunctionRow, type GlobalRow, type Manifest, type ModulesIndex, type NativeRow, type RangeRow, type ResolvedCallRow, type StringsIndex, type StringUseRow } from "./schema.ts";
import { buildStringsIndex } from "./strings.ts";

export interface BuildIndexRowsOptions {
  readonly bytes: Uint8Array;
  readonly splitResult: SplitResult;
  readonly passes: unknown;
  readonly strictEnv: boolean;
  readonly form: "segregated" | "flat";
  readonly git?: string | null;
  readonly overlayStorePath?: string;
  /** §2.5 `bridge-module` surface — see `WriteArtifactOptions.classification`
   *  (`./write.ts`) for the full rationale; identical default (build fresh,
   *  cheap, in-bundle-only) when omitted. */
  readonly classification?: ClassificationReport;
}

export interface IndexRows {
  readonly manifest: Manifest;
  readonly functionRows: readonly FunctionRow[];
  readonly modulesIndex: ModulesIndex;
  readonly callRows: readonly CallRow[];
  /** §2.2a `index/calls-resolved.jsonl` — the `require(N)` points-to edges.
   *  The DB sink has no `ix_` table for them yet (docs/BUGS.md 2026-09-05
   *  row): a DB-backed `ArtifactService` therefore serves no points-to edges,
   *  exactly as it did before this index existed. */
  readonly resolvedCallRows: readonly ResolvedCallRow[];
  readonly stringsIndex: StringsIndex;
  readonly stringUseRows: readonly StringUseRow[];
  readonly globalRows: readonly GlobalRow[];
  readonly nativeRows: readonly NativeRow[];
  readonly rangeRows: readonly RangeRow[];
}

/** Only `modulesIndex` (factory fn, `rendersJsx`, eager/lazy `DepEdge`s): the
 *  part of `buildIndexRows` that `hbc2js export` reads. Same builders, same
 *  inputs, so the rows are the ones `buildIndexRows` returns; it skips the
 *  function/string/native/range/points-to rows and the manifest, which export
 *  never reads (the native rows alone rebuild a classification report). */
export function buildModulesIndexOnly(opts: Pick<BuildIndexRowsOptions, "bytes" | "splitResult">): ModulesIndex {
  const { module, analysis, parents } = analyseForArtifact(opts.bytes, { module: opts.splitResult.module, analysis: opts.splitResult.analysis });
  const ownership = computeFnOwnership(module, parents, opts.splitResult.modules);
  const factoryInfo = buildFactoryInfo(module, opts.splitResult.modules);
  const { callRows, rendersJsxByFn } = buildSemanticIndexes(module, analysis, factoryInfo, ownership);
  return buildModulesIndex(opts.splitResult, ownership, rendersJsxByFn, callRows);
}

/** Builds every §2 index row + the `manifest.json` shape from `opts`,
 *  independent of whichever sink (JSONL files, `write.ts`; DB rows,
 *  `src/projdb/ix-write.ts`) consumes them next. */
export function buildIndexRows(opts: BuildIndexRowsOptions): IndexRows {
  const { module, analysis, parents } = analyseForArtifact(opts.bytes, { module: opts.splitResult.module, analysis: opts.splitResult.analysis });
  const ownership = computeFnOwnership(module, parents, opts.splitResult.modules);
  const factoryInfo = buildFactoryInfo(module, opts.splitResult.modules);

  // rendersJsx (reconstruction lane item 1): same reordering as write.ts —
  // functions/modules need buildSemanticIndexes's per-function map first.
  const { callRows, globalRows, stringUseRows, rendersJsxByFn } = buildSemanticIndexes(module, analysis, factoryInfo, ownership);
  const functionRows = buildFunctionsIndex(module, parents, ownership, rendersJsxByFn);
  const modulesIndex = buildModulesIndex(opts.splitResult, ownership, rendersJsxByFn, callRows);
  const stringsIndex = buildStringsIndex(module);
  const bridgeModuleIds = resolveBridgeModuleIds(module, opts.classification);
  const nativeRows = buildNativeIndex(callRows, globalRows, bridgeModuleIds);
  const rangeRows = buildRangesIndex(opts.splitResult.functionRanges);
  const resolvedCallRows = resolvePointsToCalls(module, analysis, opts.splitResult.modules, opts.splitResult.bundleKind).rows;

  // Empty on purpose: `manifest.index.semanticHash` (over `index/*.jsonl`
  // content) has no DB-path analogue — the DB sink never serialises JSONL —
  // so callers of `buildIndexRows` must not read `manifest.index.semanticHash`
  // for anything; every field the project-DB `meta` stratum actually needs
  // (`bundle`, `producer`, `render.hash`) is unaffected by this map's content.
  const semanticFiles = new Map<string, string>();
  const overlayHash = opts.overlayStorePath !== undefined && existsSync(opts.overlayStorePath) ? sha256Hex(readFileSync(opts.overlayStorePath, "utf8")) : null;

  const manifest = buildManifest({
    bytes: opts.bytes,
    module,
    splitResult: opts.splitResult,
    passes: opts.passes,
    strictEnv: opts.strictEnv,
    form: opts.form,
    semanticFiles,
    overlayHash,
    ...(opts.git !== undefined ? { git: opts.git } : {}),
  });

  return { manifest, functionRows, modulesIndex, callRows, resolvedCallRows, stringsIndex, stringUseRows, globalRows, nativeRows, rangeRows };
}
