// docs/specs/passes/07-var-naming.md §8's corpus metric: the share of
// surviving register variables (distinct `rN` still declared after every
// earlier rung and the F10 pruner) that receive a name. The spec measures
// over all five versions × base/.min/.obf; the gate measures v94 + v99 base
// variants (the gate's own version set, ~1 s) and the full matrix is a
// one-off `tools/passes-metrics.mjs` run reported in the status notes.
//
// Deviation from the spec's own stated target (recorded here, in
// the work log and the status notes, mirroring fn-naming's precedent of
// measuring reality rather than restating an unreached estimate): measured
// **3.4%** at v94+v99 base (**3.1%** over the full matrix, 39,635 surviving
// register variables; **4.1%** on the RN template bundle), not 50-70%. The
// spec's estimate assumed "single-def registers dominate the survivors" and
// that a single def is nameable; in the real output a single-def survivor is
// overwhelmingly a literal (`r9 = 10`, `r14 = ":"`) or a parameter/env alias
// (`r9 = a1`) — shapes §4.2 deliberately refuses (#7, "do not force a
// name") — and nearly every multi-def survivor is Hermes scratch reuse the
// §4.1/§6 gate refuses (`reuse-conflict`). What is named is what the spec
// licenses: `new Array`/`.push` receivers, call results, loop counters that
// are not reused, string accumulators and boolean guards.
//
// Compound upgrade (docs/specs/passes/19-reg-split.md §9 Q4, 2026-09-02/03):
// reg-split's per-store webs turned many of those "unrelated defs merged
// into one register" multi-def survivors into single-def, single-role ones,
// which a batch of new single-def heuristics in `match.ts` (container-
// subscript, object/closure literal, property-read alias, generic ident
// alias, boolean-literal flag, ordering-comparison bound, plus a widened
// `ARRAY_METHODS` and a numeric-seed accumulator) can now name honestly.
// Measured **13.1%** at v94+v99 base (**10.0%** over the full matrix,
// up from 3.1%) — short of the reg-split spec's 15% target but a ~4x gain
// with no loosening of "never lie": every added heuristic still refuses
// (`no-heuristic`) rather than guesses when its evidence does not hold
// (unit tests in `var-naming.test.ts` cover a refusal per heuristic).
// Raising recall further means new heuristics again, not a lower bar. The
// floor below is a regression guard on what this rung actually achieves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { measureVarNaming, useSharedDecompile } from "../../../tools/passes-metrics.mjs";
import { cachedDecompile } from "../../support/decompiled.ts";

useSharedDecompile(cachedDecompile);

const NAMED_PCT_FLOOR = 10;

test("var-naming corpus metric: surviving register variables that receive a name stay above the measured floor at v94+v99", () => {
  const result = measureVarNaming([94, 99], [""]);
  assert.ok(result.registerCount > 0, "expected the corpus scan to find at least one surviving register variable");
  assert.equal(result.namedPctBefore, 0, "baseline (var-naming off) must be 0% named — every register declares rN with the rung skipped");
  assert.deepEqual(result.skipped, [], "no base-variant fixture may fail to decompile");
  assert.ok(result.survivingRegisters < result.registerCount, "expected at least one register to be named somewhere in the corpus");
  assert.ok(result.namedPct >= NAMED_PCT_FLOOR, `only ${result.namedPct.toFixed(1)}% of ${result.registerCount} surviving register variables were named (floor ${NAMED_PCT_FLOOR}%)`);
});
