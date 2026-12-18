// docs/specs/passes/05-fn-naming.md §7's corpus metric: the share of
// non-global emitted functions whose declaration is no longer `_fnN`, over
// `tests/fixtures/constructs/**` at v94 only (the spec's own stated scope,
// unlike the other three rungs' all-five-versions metric) — baseline 0%,
// spec target >=80%.
//
// Deviation from the spec's own stated target (recorded here, in
// the work log and the status notes, mirroring expr-rebuild/global-access/
// call-shape's own precedent of measuring reality rather than restating an
// unreached target): measured **61.3%** (98/160) at v94, not >=80%. This is
// a real ceiling, not a bug — `functionName` is the *only* evidence
// sources this rung is licensed to use (spec §4), and a large share of the
// corpus's non-global functions are genuinely anonymous at the source level
// with no recoverable name anywhere: `17-closure-loop-var`/
// `18-closure-loop-let` (every closure is `function () {...}` passed
// straight to `.push`/an IIFE, 0/5 and 0/4), `31-microtask-ordering`/
// `29-promise-chaining`/`28-async-await-error`/`27-async-await-basic`
// (`.then(function(){})` callbacks and the async-lowering machinery's own
// anonymous continuation closures), `23`/`24`/`25`/`26`-generator-*
// (`.next`-driven iterator machinery), and `45-regex-literals` (0/1) all sit
// well under 50%. The floor below sits comfortably under the measured
// number, as a regression guard on what this rung actually achieves.
//
// 2026-12-14 (q3-r4b-1214, R4b withdrawn): the corpus has since grown; the
// measured value went from 76.6% to 74.3% (1,479 functions; 34 lost a name
// that R4b took from a member key, wrongly, since `.name` is "" there). The
// floor stays at 58.
import { test } from "node:test";
import assert from "node:assert/strict";
import { measureFnNaming, useSharedDecompile } from "../../../tools/passes-metrics.mjs";
import { cachedDecompile } from "../../support/decompiled.ts";

useSharedDecompile(cachedDecompile);

const NAMED_PCT_FLOOR = 58;

test("fn-naming corpus metric: non-global functions with a recovered name stay above the measured floor at v94", () => {
  const result = measureFnNaming();
  assert.ok(result.functionCount > 0, "expected the v94 corpus scan to find at least one non-global function");
  assert.equal(result.namedPctBefore, 0, "baseline (fn-naming off) must be 0% named — every function declares _fnN with no rung enabled");
  assert.ok(result.namedPct >= NAMED_PCT_FLOOR, `only ${result.namedPct.toFixed(1)}% of ${result.functionCount} non-global functions were renamed (floor ${NAMED_PCT_FLOOR}%)`);
});
