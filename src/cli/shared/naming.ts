// Shared helpers of the naming-overlay / readability command family.

import { readFileSync } from "node:fs";
import { ErrorCode } from "../../errors.ts";
import type { analyseModule } from "../../cfg/index.ts";
import { analyseModuleParallel } from "../../parallel/analysis-pool.ts";
import type { WorkerBackend } from "../../workers/backend.ts";
import { backendForId, resolveBackendId, BackendSelectionError } from "../../readability/backends.ts";
import { flagValue } from "./args.ts";
import { fail } from "./io.ts";

export function defaultStorePath(hbc: string | undefined, store: string | undefined): string {
  if (store !== undefined) return store;
  if (hbc !== undefined) return `${hbc}.names.json`;
  fail(ErrorCode.E_USAGE, "name/render: give --store <path> or --hbc <input.hbc>", 2, false);
}

/** The whole-bundle analysis every `name`/`render`/readability verb starts
 *  from. Goes through the worker pool: the module analysis itself is identical to `analyseModule(module,
 *  { strictEnv: true })`, and the per-function stage-A work the first
 *  `rawFrameBodies` would otherwise do on one core is precomputed across
 *  cores. `HBC2JS_WORKERS=1` takes the exact serial path. */
export async function buildAnalysis(hbc: string): Promise<ReturnType<typeof analyseModule>> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(hbc);
  } catch (e) {
    fail(ErrorCode.E_IO, `cannot read ${hbc}: ${e instanceof Error ? e.message : String(e)}`, 2, false);
  }
  return analyseModuleParallel(new Uint8Array(bytes), { strictEnv: true });
}

export function llmFillBackend(argv: readonly string[], json: boolean): WorkerBackend {
  const explicit = flagValue(argv, "--backend");
  let id;
  try {
    id = resolveBackendId(explicit, process.env);
  } catch (e) {
    fail(ErrorCode.E_USAGE, e instanceof Error ? e.message : String(e), 2, json);
  }
  if (id === "replay") {
    const recording = flagValue(argv, "--recording");
    if (recording === undefined) fail(ErrorCode.E_USAGE, "name llm-fill --backend replay requires --recording <file>", 2, json);
    return backendForId(id, { env: process.env, recordingPath: recording });
  }
  try {
    return backendForId(id, { env: process.env });
  } catch (e) {
    if (e instanceof BackendSelectionError) fail(ErrorCode.E_USAGE, e.message, 2, json);
    throw e;
  }
}
