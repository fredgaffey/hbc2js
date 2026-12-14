// Review nit (ladder H review item 1c): `stageAKey` JSON-normalises the pass options, which drops
// functions, so a run with `observe` set matched a precomputed stage-A result and silently lost its
// observations. An observed run must bypass the precomputed reuse and still see every rung.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile, prepareModule } from "../../../src/decompile.ts";
import { analyseModuleParallel, stageACoverage, stageAPassHook } from "../../../src/parallel/analysis-pool.ts";
import type { RungObservation } from "../../../src/passes/types.ts";

const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests/fixtures/constructs/04-for-loop-basic/v94.hbc")));

test("an `observe` run through stageAPassHook bypasses the precomputed stage-A result and sees every rung", async () => {
  const analysis = await analyseModuleParallel(bytes, { strictEnv: true, minFunctions: 0, passes: {} }, 2);
  assert.ok((stageACoverage(analysis) ?? 0) > 0, "precondition: the pool precomputed stage A");
  const { forced } = prepareModule(bytes);
  const prepared = { module: analysis.module, forced, analysis };

  const serial: RungObservation[] = [];
  decompile(bytes, { passes: { observe: (o) => serial.push(o) } });
  const stageA = (os: readonly RungObservation[]) => os.filter((o) => o.stage === "A").map((o) => `${o.functionIndex}:${o.before}`);

  const seen: RungObservation[] = [];
  // same pool key as the precomputation (`{}`): only `observe` (a function, invisible to the key) differs
  const passes = { observe: (o: RungObservation) => seen.push(o) };
  decompile(bytes, { prepared, passes, emit: { passes: stageAPassHook(analysis, passes) } });
  assert.ok(seen.some((o) => o.stage === "A" && o.before === "for-header"), "observe saw for-header");
  assert.deepEqual(stageA(seen), stageA(serial));
});

// Review L-1: `observe` is a function and cannot cross the worker boundary (structured clone). Before
// the fix, `analyseModuleParallel` posted `opts.passes` verbatim into the worker request and the
// pool threw an opaque DataCloneError. An observed run never reuses pool results anyway (above), so
// the pool must not be asked to clone it.
test("analyseModuleParallel with `observe` set does not throw DataCloneError and the observed run still sees every rung", async () => {
  const seen: RungObservation[] = [];
  const passes = { observe: (o: RungObservation) => seen.push(o) };
  const analysis = await analyseModuleParallel(bytes, { strictEnv: true, minFunctions: 0, passes }, 2);
  const { forced } = prepareModule(bytes);
  decompile(bytes, { prepared: { module: analysis.module, forced, analysis }, passes, emit: { passes: stageAPassHook(analysis, passes) } });
  assert.ok(seen.some((o) => o.stage === "A" && o.before === "for-header"), "observe saw for-header");
});
