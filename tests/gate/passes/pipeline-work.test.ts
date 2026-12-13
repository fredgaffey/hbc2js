// The counted-work gate (docs/PERF-TESTS.md "counted-work gate"). The pass
// pipeline's framework work (driver rounds/matches, whole-function memo
// misses, parse guard, printer misses) is counted deterministically and
// compared with tests/golden/pass-work-baseline.json. Load-immune: no clock,
// no tier skip, no timeScale. Regen:
//   HBC2JS_UPDATE_WORK_BASELINE=1 [HBC2JS_WORK_REPIN_REASON="..."] node --test tests/gate/passes/pipeline-work.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { rnTemplateRun, countedRun, RN_TEMPLATE_FIXTURE, RN_TEMPLATE_OPTIONS } from "../../support/rn-template-run.ts";
import { compareToBaseline, planRepin, flatten } from "../../support/work-baseline.ts";
import type { RunCounts, WorkBaseline } from "../../support/work-baseline.ts";
import { enabledPasses } from "../../../src/passes/registry.ts";
import { decompile } from "../../../src/decompile.ts";
import { resetWorkCounters, snapshotWorkCounters } from "../../../src/util/work-counters.ts";

const BASELINE = join(repoRoot(), "tests", "golden", "pass-work-baseline.json");
const readBaseline = (): WorkBaseline | null => (existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as WorkBaseline) : null);
const treeHashOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const REGEN = process.env["HBC2JS_UPDATE_WORK_BASELINE"] === "1";

test("T1: the counters exist and count the rn-template run", () => {
  const { code, counts } = rnTemplateRun();
  const c = counts.counters;
  for (const [k, v] of Object.entries(c)) assert.ok(Number.isInteger(v) && v >= 0, `${k} = ${v}`);
  assert.ok(c["bSiteRounds"]! > 0);
  assert.ok(c["bMatchCalls"]! >= c["bSiteRounds"]!);
  assert.ok(c["parseCalls"]! > 0);
  assert.ok(c["parseBytes"]! > code.length / 4);
  // Every pass the pipeline runs on hbc94 has an entry (version-gated rungs such
  // as fcall-diamond, v98+, are never visited on this fixture).
  const registered = new Set(enabledPasses({}).map((p) => p.name));
  const seen = Object.keys(counts.byPass);
  assert.ok(seen.length >= registered.size - 8, `byPass has ${seen.length} of ${registered.size} passes`);
  for (const n of seen) assert.ok(registered.has(n), `byPass entry ${n} is not a registered pass`);
  assert.ok(counts.byPass["expr-rebuild"]!.matches > 0);
});

test("T2: two uncached runs in one process give identical counters", () => {
  const a = countedRun().counts;
  const b = countedRun().counts;
  assert.deepEqual(b, a);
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
  const cmp = compareToBaseline(base, counts);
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
test("P-1/part-2: rn-template passes-on output hash is unchanged by the check.ts register-delta rewrite", () => {
  // Moved here from pipeline-speed.test.ts (same run as the counted gate). The
  // pin-move history lives with it.
  assert.equal(treeHashOf(rnTemplateRun().text), "5a94caf0c04f15687c1f1601da2d084dfcee099b32b806c71036a93f4aaa9c1b");
});

// T5: the regen writer's policy.
const META = { date: "2026-12-14", sha: "abc1234", treeHash: "h", fixture: "f", options: "o" };
const mk = (counters: Record<string, number>, byPass: RunCounts["byPass"] = {}): RunCounts => ({ counters, byPass });
const asBase = (r: RunCounts): WorkBaseline => ({ ...META, tolerance: 1.1, counters: r.counters, byPass: r.byPass, history: [] });

test("T5: planRepin writes falls and additions freely, demands a reason for rises", () => {
  const old = asBase(mk({ bMatchCalls: 100, bSiteRounds: 10 }, { x: { rounds: 5, matches: 50 } }));
  const fall = planRepin(old, mk({ bMatchCalls: 60, bSiteRounds: 10 }, { x: { rounds: 5, matches: 30 } }), META);
  assert.equal(fall.counters["bMatchCalls"], 60);
  assert.equal(fall.byPass["x"]!.matches, 30);
  assert.equal(fall.history.length, 0);
  const add = planRepin(old, mk({ bMatchCalls: 100, bSiteRounds: 10, newKey: 7 }, { x: { rounds: 5, matches: 50 } }), META);
  assert.deepEqual(add.history.map((h) => [h.key, h.kind, h.old]), [["newKey", "add", null]]);
  assert.throws(() => planRepin(old, mk({ bMatchCalls: 101, bSiteRounds: 10 }, { x: { rounds: 5, matches: 50 } }), META), /rise needs HBC2JS_WORK_REPIN_REASON/);
  const rise = planRepin(old, mk({ bMatchCalls: 101, bSiteRounds: 10 }, { x: { rounds: 5, matches: 50 } }), { ...META, reason: "x sees more lists" });
  assert.deepEqual(rise.history.map((h) => [h.key, h.kind, h.reason]), [["bMatchCalls", "rise", "x sees more lists"]]);
});

test("T5: a total's rise covered by newly added passes x tolerance needs no reason", () => {
  const old = asBase(mk({ bMatchCalls: 100 }, { x: { rounds: 5, matches: 100 } }));
  const next = planRepin(old, mk({ bMatchCalls: 150 }, { x: { rounds: 5, matches: 100 }, y: { rounds: 2, matches: 50 } }), META);
  assert.equal(next.counters["bMatchCalls"], 150);
  assert.throws(() => planRepin(old, mk({ bMatchCalls: 160 }, { x: { rounds: 5, matches: 100 }, y: { rounds: 2, matches: 50 } }), META), /rise needs/);
});

test("T5: compareToBaseline flags >10% rises and unpinned keys, notes falls", () => {
  const base = asBase(mk({ a: 100, b: 100, c: 100 }));
  const cmp = compareToBaseline(base, mk({ a: 110, b: 111, c: 50, d: 1 }));
  assert.deepEqual(cmp.over.map((o) => o.key), ["b"]);
  assert.deepEqual(cmp.unpinned, ["d"]);
  assert.deepEqual(cmp.falls.map((f) => f.key), ["c"]);
});

test("T6: resetting the counters mid-decompile does not change the output; the counter module has no imports", () => {
  const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "01-if-else-chain", "v94.hbc")));
  const plain = decompile(bytes, {}).code;
  resetWorkCounters();
  const again = decompile(bytes, {}).code;
  resetWorkCounters();
  assert.equal(again, plain);
  assert.ok(snapshotWorkCounters().parseCalls === 0);
  const src = readFileSync(join(repoRoot(), "src", "util", "work-counters.ts"), "utf8");
  assert.equal(/^\s*(import|export)[^;\n]*from\s/m.test(src), false, "work-counters.ts imports nothing");
  assert.equal(/\bimport\s*\(|process\.env/.test(src), false);
});
