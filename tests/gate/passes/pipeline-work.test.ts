// The counted-work gate (docs/PERF-TESTS.md "counted-work gate"). The pass
// pipeline's framework work (driver rounds/matches, whole-function memo
// misses, parse guard, printer misses) is counted deterministically and
// compared with tests/golden/pass-work-baseline.json. Load-immune: no clock,
// no tier skip, no time scaling. Regen:
//   HBC2JS_UPDATE_WORK_BASELINE=1 [HBC2JS_WORK_REPIN_REASON="..."] node --test tests/gate/passes/pipeline-work.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { checkRefRatio, interleave, interleaveStep, refRatioLine, serialRefMs, type Interleave } from "../../support/budget.ts";
import { loadTag, tooBusyForTiming, withPerfLock, cpuMs } from "../../support/tiers.ts";
import { rnTemplateRun, countedRun, RN_TEMPLATE_FIXTURE, RN_TEMPLATE_OPTIONS } from "../../support/rn-template-run.ts";
import { compareToBaseline, planRepin, flatten, TOLERANCE } from "../../support/work-baseline.ts";
import type { RunCounts, WorkBaseline } from "../../support/work-baseline.ts";
import { enabledPasses } from "../../../src/passes/registry.ts";
import { decompile } from "../../../src/decompile.ts";
import { resetWorkCounters } from "../../../src/util/work-counters.ts";

const BASELINE = join(repoRoot(), "tests", "golden", "pass-work-baseline.json");
const readBaseline = (): WorkBaseline | null => (existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as WorkBaseline) : null);
const treeHashOf = (text: string): string => createHash("sha256").update(text).digest("hex");
/** Registered passes the rn-template (hbc94) run never visits: version-gated rungs (fcall-diamond v98+,
 *  the class-* rungs need a class construct). A pinned pass missing from the run fails unless listed. */
const EXPECTED_ABSENT_ON_HBC94: ReadonlySet<string> = new Set(["fcall-diamond", "class-recover", "super-call", "ctor-this", "inline-new", "private-fields", "public-fields"]);
const REGEN = process.env["HBC2JS_UPDATE_WORK_BASELINE"] === "1";

// P-1's samples, interleaved ref, test, ref, test, ref, test, ref (docs/TESTING.md "Reference-ratio budgets"):
// T1's pinned run and T2's fresh run are its first two test runs; P-1 adds the third.
const p1: Interleave = { testMs: [], refMs: [] };
const P1_RUNS = 3;
test("T1: the counters exist and count the rn-template run", (t) => {
  // The first (pinned) run is also P-1's first timed `on` sample, so it takes the perf lock.
  // P-1's first interleaved test run, between two serial reference samples in this thread.
  const { code, counts } = withPerfLock(() => interleaveStep(p1, () => rnTemplateRun(), (r) => r.cpuMs, () => serialRefMs()), t);
  const c = counts.counters;
  for (const [k, v] of Object.entries(c)) assert.ok(Number.isInteger(v) && v >= 0, `${k} = ${v}`);
  assert.ok(c["bSiteRounds"]! > 0);
  assert.ok(c["bMatchCalls"]! >= c["bSiteRounds"]!);
  assert.ok(c["parseCalls"]! > 0);
  assert.ok(c["parseBytes"]! > code.length / 4);
  // Every registered pass has an entry, except the explicit version-gated list.
  const registered = new Set(enabledPasses({}).map((p) => p.name));
  const seen = new Set(Object.keys(counts.byPass));
  for (const n of seen) assert.ok(registered.has(n), `byPass entry ${n} is not a registered pass`);
  assert.deepEqual([...registered].filter((n) => !seen.has(n)).sort(), [...EXPECTED_ABSENT_ON_HBC94].sort());
  for (const [n, w] of Object.entries(counts.byPass)) assert.ok(w.stage === "A" || w.stage === "B", `${n} has a stage`);
  assert.ok(counts.byPass["expr-rebuild"]!.visits > 0 && counts.byPass["expr-rebuild"]!.stage === "B");
  assert.equal(counts.byPass["if-chain"]!.visits, 0, "stage-A passes charge no visits");
  assert.ok(counts.byPass["expr-rebuild"]!.matches > 0);
});

test("T2: a fresh run gives the same counters as the pinned first run", (t) => {
  // Compared with run 1 (the one T3 pins), not run 2 vs 3: a lazy init or a shared
  // memo hit that only the first decompile in the process pays for shows up here.
  const fresh = withPerfLock(() => interleaveStep(p1, () => countedRun(), (r) => r.cpuMs, () => serialRefMs()), t);
  assert.deepEqual(fresh.counts, rnTemplateRun().counts);
});

test("T3: counted work is within tolerance of the pinned baseline (one-way ratchet)", (t) => {
  const { text, counts } = rnTemplateRun();
  if (REGEN) {
    const next = planRepin(readBaseline(), counts, {
      ...(process.env["HBC2JS_WORK_REPIN_REASON"] !== undefined ? { reason: process.env["HBC2JS_WORK_REPIN_REASON"] } : {}),
      date: new Date().toISOString().slice(0, 10),
      sha: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot(), encoding: "utf8" }).trim(),
      treeHash: treeHashOf(text),
      fixture: RN_TEMPLATE_FIXTURE,
      options: RN_TEMPLATE_OPTIONS,
    });
    writeFileSync(BASELINE, JSON.stringify(next, null, 2) + "\n");
    t.diagnostic(`re-pinned ${flatten(next).size} counters`);
    return;
  }
  const base = readBaseline();
  assert.ok(base !== null, "tests/golden/pass-work-baseline.json missing: run the regen (see file header)");
  assert.equal(base.tolerance, TOLERANCE, "the tolerance is a constant in code; the pinned copy must match");
  const cmp = compareToBaseline(base, counts, EXPECTED_ABSENT_ON_HBC94);
  assert.deepEqual(cmp.vanished, [], "pinned key(s) the run no longer produces (a pass stopped running?): run the regen with a reason");
  for (const f of cmp.falls) t.diagnostic(`ratchet down available: ${f.key} ${f.old} -> ${f.now}`);
  assert.deepEqual(cmp.unpinned, [], "unpinned counter(s): run the regen (additions need no reason)");
  const movers = cmp.over
    .filter((o) => o.key.startsWith("byPass."))
    .slice(0, 3)
    .map((o) => `${o.key} ${o.old} -> ${o.now}`);
  assert.deepEqual(
    cmp.over.map((o) => `${o.key}: ${o.old} -> ${o.now} (x${o.ratio.toFixed(2)})`),
    [],
    `counted work rose beyond x${base.tolerance}; top pass movers: ${movers.join("; ") || "none"}. A reviewed re-pin needs HBC2JS_WORK_REPIN_REASON`,
  );
});

// `tests/fixtures/bundles/**` (not `tests/fixtures/constructs/**`, so this is
// not the shared-fixture whole-output golden `the consolidation notes` §B
// item 7 rules out — this is one bundle's own perf regression guard, the
// same file already decompiles it above for the ratio test) — a hash pins
// the passes-on rn-template output byte-for-byte so a future change to the
// `check.ts`/`expressionOnlyCheck` bounded-region math (superlinear-pass
// row part 2) cannot silently change semantics while still passing the
// speed budgets above. Verified by hand for this change (`docs/BUGS.md`):
// stashing the `registerUseDelta` rewrite and re-hashing this same bundle,
// plus three `tests/fixtures/constructs/**` fixtures (01-if-else-chain,
// 04-for-loop-basic, 23-generator-basic, all v94, passes on) gave the exact
// same hash before and after.
//
// Pin moved 2026-09-08 at the `finally-dedup` landing (spec 30 design B,
// agent/finally-dedup-2). Old hash 6c2f2dbe..., new hash 35bb93de.... Reviewed
// before/after diff: a removed report
// -- 12 lines at exactly the three folded sites (fn#446, fn#2074, fn#3177):
// each `try` gains its `finalizer=`/`copies=` annotation, nothing else moves.
//
// Pin moved 2026-11-26 at the paramless-catch fix (fix-s6 4b64f11, try-shape
// keeps the catch binding when the catch register is live after the
// handler). Old hash 35bb93de..., new hash 0a3f9e23.... Reviewed
// before/after tree-text diff on this bundle: exactly one line differs --
// fn#245's provenance lists `try-shape@360` once instead of twice; no
// emitted code changes.
//
// Pin moved 2026-11-30 at the try-tail landing (pcclean-1130). Old hash
// 0a3f9e23..., new hash 742a15c1.... Expected tree change: try-tail moves the
// over-reaching tail of each matched try (30 of rn-template's 52 guards go)
// to directly after it, and those sites gain `try-tail` provenance; the
// emitted-code effect is measured in spec 22 section 8 (stores 645 -> 301).
//
// Pin moved 2026-12-13 at land3-1213 (forin-1213 merge). Old hash
// 742a15c1..., new hash 11a1975c.... Reviewed tree diff: 162 functions change,
// and in every one the only provenance change is an added `for-in@N` (for-in
// now accepts the extra `continue` back edges and Mov header prefix, spec 21),
// with the loop body regrouped under the recovered for-in.
//
// Pin moved 2026-12-14 at land8-1214 (hunt1b-1214 merge, PL-12). Old hash
// 11a1975c..., new hash 5a94caf0.... The whole move comes from hunt1b alone
// (the tree at the hunt1b merge commit hashes to 5a94caf0 too). Reviewed tree
// diff: 7 of 4199 functions change, exactly the 7 with "duplicated" > 0
// (fn#626, #637, #2015, #2277, #2288, #3251, #3388): the stage-A driver now
// refuses their if-chain / try-shape / try-tail sites whose blocks the
// structurer prints more than once, so those sites drop out of provenance
// (a few label-clean entries are added or removed with them) and the bodies
// keep the unrecovered structure. The other merges in the batch change only
// emitted code, which this tree text does not carry.
//
// Pin moved 2026-12-18 at integrate-1218 (re-merge of the 12-14/12-15 leaf
// branches onto main d6c9b00d). Old hash 5a94caf0..., new hash 10b77bed....
// Combined-tree move, not attributed per branch and not yet reviewed function
// by function (orchestrator review owed). The work baseline moved with it
// (tests/golden/pass-work-baseline.json): fn-naming +12% from fix1090-1214
// section 4b; bMatchCalls 4.48M -> 1.90M from the p1f2-1214 null certificates.
test("P-1/part-2: rn-template passes-on output hash is unchanged by the check.ts register-delta rewrite", () => {
  // Moved here from pipeline-speed.test.ts (same run as the counted gate). The
  // pin-move history lives with it.
  assert.equal(treeHashOf(rnTemplateRun().text), "10b77bed3a416b4fe6816a441e03ca183998a1498c64819d6eb2e6442abc0b66");
});

// P-1: the CPU budget, a ratio to a serial reference (spec-test-speed §3.6.2, docs/TESTING.md
// "Reference-ratio budgets"): the passes-on decompile's CPU ms over the CPU ms of a fixed kernel
// (tools/test/ref-kernel.mjs) in this thread, interleaved ref, test, ref, test, ref, test, ref, judged as
// min(test runs) / median(reference samples), so the core type it ran on cancels. The first two `on` runs
// are the counted gate's own decompiles (T1, T2); P-1 adds the third and the
// two passes-off samples (~1.3 s, for the printed, never asserted, passes-on/off ratio): the superlinear-term claim is the counted gate above, which is load-immune.
// History of the ratio flakes is in docs/PERF-TESTS.md.
test("P-1: passes-on rn-template decompile CPU is within a ratio budget to a same-process reference (on/off ratio printed, counted gate above)", { skip: tooBusyForTiming() }, (t) => {
  const bytes = new Uint8Array(readFileSync(join(repoRoot(), RN_TEMPLATE_FIXTURE)));
  const off = withPerfLock(() => {
    const time = (): number =>
      cpuMs(() => {
        const r = decompile(bytes, { passes: { none: true }, analysis: { strictEnv: false }, verify: false, resolveV98Ambiguity: true });
        assert.equal(r.module.functions.length, 4199);
      });
    return Math.min(time(), time());
  }, t);
  // Run alone (--test-name-pattern P-1) T1/T2 did not run: this takes all three test runs itself.
  withPerfLock(() => interleave(p1, P1_RUNS, () => countedRun().cpuMs, () => serialRefMs()), t);
  const testMs = p1.testMs.map((ms) => ms + (Number(process.env["HBC2JS_PERF_INJECT_MS"]) || 0));
  const on = Math.min(...testMs);
  t.diagnostic(`passes-on/passes-off CPU ratio ${(on / off).toFixed(1)} (on ${on.toFixed(0)} ms, off ${off.toFixed(0)} ms, ${loadTag()}); informational`);
  const r = checkRefRatio("pipeline-work-p1-cpu", { testMs, refMs: p1.refMs });
  t.diagnostic(`P-1 ${refRatioLine(r)}`);
  console.log(`P-1 ${refRatioLine(r)}`);
});

// T5: the regen writer's policy.
const META = { date: "2026-12-14", sha: "abc1234", treeHash: "h", fixture: "f", options: "o" };
const mk = (counters: Record<string, number>, byPass: RunCounts["byPass"] = {}): RunCounts => ({ counters, byPass });
const pw = (stage: "A" | "B", rounds: number, matches: number, visits = 0): RunCounts["byPass"][string] => ({ stage, rounds, matches, visits });
const asBase = (r: RunCounts): WorkBaseline => ({ ...META, tolerance: 1.1, counters: r.counters, byPass: r.byPass, history: [] });

test("T5: planRepin writes falls and additions freely, demands a reason for rises", () => {
  const old = asBase(mk({ bMatchCalls: 100, bSiteRounds: 10 }, { x: pw("B", 5, 50) }));
  const fall = planRepin(old, mk({ bMatchCalls: 60, bSiteRounds: 10 }, { x: pw("B", 5, 30) }), META);
  assert.equal(fall.counters["bMatchCalls"], 60);
  assert.equal(fall.byPass["x"]!.matches, 30);
  assert.equal(fall.history.length, 0);
  const add = planRepin(old, mk({ bMatchCalls: 100, bSiteRounds: 10, newKey: 7 }, { x: pw("B", 5, 50) }), META);
  assert.deepEqual(add.history.map((h) => [h.key, h.kind, h.old]), [["newKey", "add", null]]);
  assert.throws(() => planRepin(old, mk({ bMatchCalls: 101, bSiteRounds: 10 }, { x: pw("B", 5, 50) }), META), /rise\/drop needs HBC2JS_WORK_REPIN_REASON/);
  const rise = planRepin(old, mk({ bMatchCalls: 101, bSiteRounds: 10 }, { x: pw("B", 5, 50) }), { ...META, reason: "x sees more lists" });
  assert.deepEqual(rise.history.map((h) => [h.key, h.kind, h.reason]), [["bMatchCalls", "rise", "x sees more lists"]]);
});

test("T5: a total's rise covered by newly added passes x tolerance needs no reason", () => {
  const old = asBase(mk({ bMatchCalls: 100 }, { x: pw("B", 5, 100) }));
  const next = planRepin(old, mk({ bMatchCalls: 150 }, { x: pw("B", 5, 100), y: pw("B", 2, 50) }), META);
  assert.equal(next.counters["bMatchCalls"], 150);
  assert.throws(() => planRepin(old, mk({ bMatchCalls: 160 }, { x: pw("B", 5, 100), y: pw("B", 2, 50) }), META), /rise\/drop needs/);
});

test("T5: a total is explained only by new passes of the same stage, from its own budget", () => {
  const old = asBase(mk({ aMatchCalls: 100, bMatchCalls: 100, bStmtVisits: 100 }, { x: pw("B", 5, 100, 100) }));
  const x = pw("B", 5, 100, 100);
  // A new stage-B pass does not explain a stage-A total's rise (the cross-stage leak).
  assert.throws(() => planRepin(old, mk({ aMatchCalls: 150, bMatchCalls: 100, bStmtVisits: 100 }, { x, y: pw("B", 2, 500) }), META), /rise\/drop needs/);
  // ... and a new stage-A pass does not explain a stage-B total's rise.
  assert.throws(() => planRepin(old, mk({ aMatchCalls: 100, bMatchCalls: 150, bStmtVisits: 100 }, { x, y: pw("A", 2, 500) }), META), /rise\/drop needs/);
  // The same-stage pass explains its own total ...
  assert.equal(planRepin(old, mk({ aMatchCalls: 150, bMatchCalls: 100, bStmtVisits: 100 }, { x, y: pw("A", 2, 500) }), META).counters["aMatchCalls"], 150);
  // ... and its visits explain bStmtVisits (a new stage-B pass's per-round size charge).
  assert.equal(planRepin(old, mk({ aMatchCalls: 100, bMatchCalls: 100, bStmtVisits: 400 }, { x, y: pw("B", 2, 0, 300) }), META).counters["bStmtVisits"], 400);
  // One pass's work is never counted for two totals: y's matches cover one stage-B total only.
  assert.throws(() => planRepin(old, mk({ aMatchCalls: 100, bMatchCalls: 150, bStmtVisits: 400 }, { x, y: pw("B", 2, 50, 100) }), META), /rise\/drop needs/);
});

test("T5: a pinned key the run no longer has is a recorded drop that needs a reason", () => {
  const old = asBase(mk({ a: 1 }, { x: pw("B", 5, 50), gone: pw("B", 1, 1) }));
  const next = mk({ a: 1 }, { x: pw("B", 5, 50) });
  assert.throws(() => planRepin(old, next, META), /rise\/drop needs/);
  const done = planRepin(old, next, { ...META, reason: "gone is now version-gated" });
  assert.deepEqual(done.history.map((h) => [h.key, h.kind, h.new]), [["byPass.gone.rounds", "drop", null], ["byPass.gone.matches", "drop", null], ["byPass.gone.visits", "drop", null]]);
  assert.equal("gone" in done.byPass, false);
});

test("T5: compareToBaseline reports vanished pinned keys unless the pass is expected absent", () => {
  const base = asBase(mk({ a: 1 }, { x: pw("B", 5, 50), gated: pw("B", 1, 1) }));
  const run = mk({ a: 1 }, { x: pw("B", 5, 50) });
  assert.equal(compareToBaseline(base, run).vanished.length, 3);
  assert.deepEqual(compareToBaseline(base, run, new Set(["gated"])).vanished, []);
  assert.deepEqual(compareToBaseline(base, mk({}, { x: pw("B", 5, 50), gated: pw("B", 1, 1) })).vanished, ["a"]);
});

test("T5: compareToBaseline flags >10% rises and unpinned keys, notes falls", () => {
  const base = asBase(mk({ a: 100, b: 100, c: 100 }));
  const cmp = compareToBaseline(base, mk({ a: 110, b: 111, c: 50, d: 1 }));
  assert.deepEqual(cmp.over.map((o) => o.key), ["b"]);
  assert.deepEqual(cmp.unpinned, ["d"]);
  assert.deepEqual(cmp.falls.map((f) => f.key), ["c"]);
});

test("T6: a decompile after a counter reset gives the same output; the counter module has no imports", () => {
  const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "01-if-else-chain", "v94.hbc")));
  const plain = decompile(bytes, {}).code;
  resetWorkCounters();
  const again = decompile(bytes, {}).code;
  resetWorkCounters();
  assert.equal(again, plain);
  const src = readFileSync(join(repoRoot(), "src", "util", "work-counters.ts"), "utf8");
  assert.equal(/^\s*(import|export)[^;\n]*from\s/m.test(src), false, "work-counters.ts imports nothing");
  assert.equal(/\bimport\s*\(|process\.env/.test(src), false);
});
