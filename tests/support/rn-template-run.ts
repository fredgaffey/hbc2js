// One shared rn-template passes-on decompile with the framework work
// counters bracketed around it (the part-2 hash and the counted-work gate
// read the same run).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./paths.ts";
import { decompile, decompileTree } from "../../src/decompile.ts";
import { resetWorkCounters, snapshotWorkCounters } from "../../src/util/work-counters.ts";
import type { RunCounts } from "./work-baseline.ts";

export const RN_TEMPLATE_FIXTURE = "tests/fixtures/bundles/rn-template-0.72/index.android.hbc";
export const RN_TEMPLATE_OPTIONS = "decompile (stage A + B) passes:{} strictEnv:false verify:false resolveV98Ambiguity:true";

export interface RnTemplateRun {
  /** decompileTree text (stage A only): what the part-2 hash pins. */
  readonly text: string;
  /** Emitted JS of the full pipeline. */
  readonly code: string;
  readonly counts: RunCounts;
}

const bytesOf = (): Uint8Array => new Uint8Array(readFileSync(join(repoRoot(), RN_TEMPLATE_FIXTURE)));
const OPTS = { passes: {}, analysis: { strictEnv: false }, verify: false, resolveV98Ambiguity: true } as const;

/** One uncached full-pipeline (stage A + B) decompile, counters bracketed. */
export function countedRun(): { readonly code: string; readonly counts: RunCounts } {
  const bytes = bytesOf();
  resetWorkCounters();
  const { code } = decompile(bytes, OPTS);
  const { byPass, ...counters } = snapshotWorkCounters();
  return { code, counts: { counters, byPass } };
}

let cached: RnTemplateRun | undefined;

export function rnTemplateRun(): RnTemplateRun {
  if (cached === undefined) {
    const r = countedRun();
    cached = { ...r, text: decompileTree(bytesOf(), OPTS) };
  }
  return cached;
}
