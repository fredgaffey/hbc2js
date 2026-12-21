// Crawler plan T20 (spec-ui-crawler §5.4, AT-14; AT-10's coverage part on one episode): function
// coverage in the VM. The original is spliced (T08, `__hbcCov(N);`), the crawl prelude's coverage
// fragment (boot-host/prelude/coverage.ts, on only when `plan.crawl.coverage` is set) keeps the
// bitmap and dumps it once at the end of the episode as `crawl.cov {covered}` (shared/rle.js), and
// report.ts folds it into coverage/1. The self-check (src/crawl/self-check.ts) replays the episode on
// the uninstrumented original and flags any difference as `instrumentation-leak`.
// Hand counts are over the app module (`__d(..., 1)`): the map's names say which function is which.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { bootTrace, bootWith } from "../../../src/harness/boot-equiv.ts";
import type { BootTraceResult } from "../../../src/harness/boot-equiv.ts";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import type { HermesVm } from "../../../src/harness/hermes-vm.ts";
import { installGlobalEvidence, RN_CORE_PRESENT } from "../../../src/harness/native-manifest.ts";
import { crawlFragments, hostPrelude, planFromManifest } from "../../../src/harness/boot-host/index.ts";
import type { CrawlAction, CrawlEpisode, HostPlan } from "../../../src/harness/boot-host/index.ts";
import { uiOpRecords } from "../../../src/harness/boot-host/project.ts";
import { spliceCoverage } from "../../../src/crawl/coverage/splice.ts";
import { decodeBits } from "../../../src/crawl/coverage/rle.ts";
import { buildCoverageReport, covFromTrace, coverageCounts } from "../../../src/crawl/coverage/report.ts";
import { selfCheck } from "../../../src/crawl/self-check.ts";
import type { CrawlRecord } from "../../../src/crawl/normalise.ts";
import { validateCoverage } from "../../../src/crawl/schema.ts";
import { nodeVmEngine } from "../../support/node-vm-engine.ts";
import { crawlFixtureSource } from "../../support/crawl-fixtures.ts";
import { requireOracles } from "../../support/tiers.ts";

const ARCHES = ["paper", "fabric"] as const;
type Rec = { k: string; [key: string]: unknown };
const NEXT: CrawlAction = { kind: "tap", sel: { path: [], testID: "next", kind: "tap" } };
const SHA = "0".repeat(64);

function plan(src: string, episode: CrawlEpisode, functions: number | null): HostPlan {
  const natives = { schema: "boot-native/1" as const, present: { ...RN_CORE_PRESENT }, installGlobals: installGlobalEvidence(src) };
  return { ...planFromManifest(natives), crawl: functions === null ? { episode } : { episode, coverage: { functions } } };
}
function run(src: string, episode: CrawlEpisode, functions: number | null, hermes?: HermesVm): BootTraceResult {
  const opts = { seed: 0, firstNative: 100000, host: plan(src, episode, functions), run: { horizonMs: 1000 } };
  const r = hermes === undefined ? bootWith(nodeVmEngine(), src, opts) : bootTrace(src, { ...opts, vm: hermes.path });
  assert.equal(r.ran, true, r.why ?? "");
  assert.equal(r.bootError, null, JSON.stringify(r.bootError));
  assert.deepEqual(r.trace.records.filter((x) => x.k === "err"), [], "no errors");
  return r;
}
const recs = (r: BootTraceResult): Rec[] => r.trace.records as unknown as Rec[];
/** The trace as T07's normaliser reads it. The ui.op call records carry the model's normal form (not
 *  raw ops), so here they are compared as native calls: any UI difference still diverges. */
const asCrawl = (r: BootTraceResult): CrawlRecord[] => recs(r).map((x): CrawlRecord =>
  (x.k === "call" ? { k: "native", fn: String(x["fn"]), args: (x["args"] ?? []) as never[] } : x as CrawlRecord));

/** Splice the fixture, run one episode with coverage on, return the app module's covered names. */
function covered(name: string, arch: "paper" | "fabric", actions: CrawlAction[], mutant?: string, hermes?: HermesVm): { app: string[]; bits: string; total: number } {
  const sp = spliceCoverage(crawlFixtureSource(name, arch, mutant, []));
  const r = run(sp.code, { actions, settleMs: 100 }, sp.map.length, hermes);
  const bits = covFromTrace(recs(r) as unknown as CrawlRecord[]);
  assert.notEqual(bits, null, "one crawl.cov record");
  const b = decodeBits(bits!);
  assert.equal(b.length, sp.map.length, "one bit per spliced function");
  const app = sp.map.filter((f) => f.metroModuleId === 1 && b[f.id] === 1).map((f) => f.name ?? "<anon>");
  return { app, bits: bits!, total: sp.map.length };
}

for (const arch of ARCHES) {
  test(`T20 ${arch}: three-deep covered set equals the hand count (boot only, then two taps)`, () => {
    // app module: factory, neverCalled, screen3Render, App, onPress (named by its key), the getter
    assert.deepEqual(covered("three-deep", arch, []).app.sort(), ["<anon>", "<anon>", "App"].sort());
    const two = covered("three-deep", arch, [NEXT, NEXT]);
    assert.deepEqual(two.app.sort(), ["<anon>", "<anon>", "App", "onPress", "screen3Render"].sort());
    assert.ok(!two.app.includes("neverCalled"), "a known-unreached function stays 0");
  });

  test(`T20 ${arch}: a mutant changes the bitmap (dead-end never reaches screen3Render)`, () => {
    const base = covered("three-deep", arch, [NEXT, NEXT]);
    const dead = covered("three-deep", arch, [NEXT, NEXT], "dead-end");
    assert.notEqual(dead.bits, base.bits);
    assert.deepEqual(dead.app.sort(), ["<anon>", "<anon>", "App", "onPress"].sort());
  });
}

test("T20: the bitmap has one bit per function even when the last never runs; the counter is not enumerable", () => {
  const src = crawlFixtureSource("three-deep", "paper", undefined, [])
    + "\nconsole.log(\"cov-enum:\" + Object.prototype.propertyIsEnumerable.call(globalThis, \"__hbc\" + \"Cov\"));\nfunction lastNeverCalled() { return 0; }\n";
  const sp = spliceCoverage(src);
  const r = run(sp.code, { actions: [], settleMs: 100 }, sp.map.length);
  const b = decodeBits(covFromTrace(recs(r) as unknown as CrawlRecord[])!);
  assert.equal(sp.map[sp.map.length - 1]!.name, "lastNeverCalled");
  assert.equal(b.length, sp.map.length);
  assert.equal(b[b.length - 1], 0);
  assert.ok(JSON.stringify(recs(r)).includes("cov-enum:false"), "the counter global is non-enumerable");
});

test("T20: coverage.json from one episode validates and counts the covered functions", () => {
  const sp = spliceCoverage(crawlFixtureSource("three-deep", "fabric", undefined, []));
  const r = run(sp.code, { actions: [NEXT, NEXT], settleMs: 100 }, sp.map.length);
  const c = buildCoverageReport({ originalSha256: SHA, map: sp.map, covered: [covFromTrace(recs(r) as unknown as CrawlRecord[])], hbcFunctionCount: null });
  assert.deepEqual(validateCoverage(c), []);
  const n = coverageCounts(c);
  assert.equal(n.total, sp.map.length);
  assert.equal(n.covered, decodeBits(c.covered).filter((x) => x === 1).length);
  assert.ok(n.covered > 5 && n.covered < n.total);
});

test("T20: without plan.crawl.coverage there is no counter and no crawl.cov record", () => {
  const src = crawlFixtureSource("three-deep", "paper", undefined, []);
  const r = run(src, { actions: [NEXT] , settleMs: 100 }, null);
  assert.equal(recs(r).some((x) => x.k === "crawl.cov"), false);
  // the spliced bundle needs the counter: without coverage it throws at its first function
  const sp = spliceCoverage(src);
  const opts = { seed: 0, firstNative: 100000, host: plan(sp.code, { actions: [] }, null), run: { horizonMs: 1000 } };
  const bad = bootWith(nodeVmEngine(), sp.code, opts);
  assert.notEqual(bad.bootError, null);
});

test("T20: crawl.cov comes once, after the last crawl record and before the run end", () => {
  const sp = spliceCoverage(crawlFixtureSource("three-deep", "paper", undefined, []));
  const r = recs(run(sp.code, { actions: [NEXT], settleMs: 100 }, sp.map.length));
  const at = r.findIndex((x) => x.k === "crawl.cov");
  assert.equal(r.filter((x) => x.k === "crawl.cov").length, 1);
  assert.equal(Object.keys(r[at]!).sort().join(","), "covered,k");
  const end = r.findIndex((x) => x.k === "call" && x["fn"] === "__hbcRunEnd");
  assert.equal(end, at + 1);
  assert.ok(r.slice(at + 1).every((x) => !x.k.startsWith("crawl.")));
});

for (const arch of ARCHES) {
  test(`T20 ${arch}: self-check: two-screen reports none; the fn-length mutant is instrumentation-leak, INCONCLUSIVE (AT-14)`, () => {
    const actions: CrawlAction[] = [{ kind: "type", sel: { path: [], testID: "input", kind: "type" }, text: "x" }, NEXT, { kind: "back" }];
    for (const [mutant, leak] of [[undefined, false], ["fn-length", true]] as const) {
      const src = crawlFixtureSource("two-screen", arch, mutant, []);
      const sp = spliceCoverage(src);
      const ep: CrawlEpisode = { actions, settleMs: 100 };
      const orig = run(src, ep, null), inst = run(sp.code, ep, sp.map.length);
      const chk = selfCheck({ id: "s0", arch, actions: [], original: asCrawl(orig), instrumented: asCrawl(inst) });
      assert.equal(chk.status, leak ? "instrumentation-leak" : "clean", String(mutant));
      if (leak) {
        assert.equal(chk.divergence?.segment, 0, "the leak shows in the boot segment");
        assert.equal(chk.result.verdict, "INCONCLUSIVE");
        assert.equal(chk.result.reason, "instrumentation-leak");
      } else {
        assert.equal(chk.result.verdict, "EQUIVALENT");
        assert.deepEqual(uiOpRecords(inst.trace), uiOpRecords(orig.trace), "the counters change no op");
      }
    }
  });
}

test("T20: the coverage fragment is fixed text, only under plan.crawl", () => {
  assert.equal(hostPrelude(planFromManifest(null)).includes("__hbcCov"), false);
  const f = crawlFragments();
  for (const g of ["__hbcCov", "crawl.cov", "__hbcCrawlRle"]) assert.ok(f.includes(g), g);
  assert.equal(f.includes("${"), false);
});

function pinVm(t: TestContext): HermesVm | null {
  const v = findAllHermesVms().find((x) => x.hbcVersion === 96) ?? findAllHermesVms().find((x) => x.hbcVersion === 99);
  if (v !== undefined) return v;
  if (requireOracles()) throw new Error("no Hermes v96/v99 VM");
  t.skip("no Hermes v96/v99 VM");
  return null;
}

test("T20 Hermes pin: three-deep bitmaps on v96 equal the Node-vm bitmaps; bytecode toString hides the splice", (t) => {
  const v = pinVm(t);
  if (v === null) return;
  for (const arch of ARCHES) {
    for (const mutant of [undefined, "dead-end"]) {
      assert.equal(covered("three-deep", arch, [NEXT, NEXT], mutant, v).bits, covered("three-deep", arch, [NEXT, NEXT], mutant).bits, `${arch} ${String(mutant)}`);
    }
  }
  // Hermes compiles the source to bytecode, so Function.prototype.toString does not show the
  // counters: the fn-length mutant gives the same trace instrumented or not (spec §5.4: the leak is
  // a source-mode effect; the self-check still runs and reports none here).
  const actions: CrawlAction[] = [NEXT];
  const src = crawlFixtureSource("two-screen", "paper", "fn-length", []);
  const sp = spliceCoverage(src);
  const orig = run(src, { actions, settleMs: 100 }, null, v), inst = run(sp.code, { actions, settleMs: 100 }, sp.map.length, v);
  assert.equal(selfCheck({ id: "h", arch: "paper", actions: [], original: asCrawl(orig), instrumented: asCrawl(inst) }).status, "clean");
});
