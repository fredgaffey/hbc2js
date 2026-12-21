// Crawler plan T20 (spec-ui-crawler §5.4): coverage/1 from per-episode `crawl.cov` records
// (src/crawl/coverage/report.ts), the HBC function index for decompiled originals (the decompiler's
// `// fn#K` provenance line), and the instrumentation self-check (src/crawl/self-check.ts) on
// synthetic traces. Pure: no VM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { spliceCoverage } from "../../../src/crawl/coverage/splice.ts";
import { encodeBits } from "../../../src/crawl/coverage/rle.ts";
import { buildCoverageReport, covFromTrace, coverageCounts, hbcFunctionIds, unionCovered, withHbcIds } from "../../../src/crawl/coverage/report.ts";
import { selfCheck, withSelfCheck } from "../../../src/crawl/self-check.ts";
import type { CrawlRecord } from "../../../src/crawl/normalise.ts";
import { validateCoverage } from "../../../src/crawl/schema.ts";
import { repoRoot } from "../../support/paths.ts";

const SHA = "a".repeat(64);
const cov = (bits: number[]): CrawlRecord => ({ k: "crawl.cov", covered: encodeBits(bits) } as unknown as CrawlRecord);

test("T20 report: covFromTrace takes the one crawl.cov record; none gives null; two throw", () => {
  assert.equal(covFromTrace([{ k: "end" } as CrawlRecord]), null);
  assert.equal(covFromTrace([cov([0, 1, 1]), { k: "end" } as CrawlRecord]), "1,2");
  assert.throws(() => covFromTrace([cov([1]), cov([1])]), /more than one crawl\.cov/);
  assert.throws(() => covFromTrace([{ k: "crawl.cov", covered: 3 } as unknown as CrawlRecord]), /without a covered string/);
});

test("T20 report: unionCovered ORs episodes, skips missing ones, rejects a length mismatch", () => {
  assert.equal(unionCovered([encodeBits([1, 0, 0, 0]), null, encodeBits([0, 0, 1, 0])], 4), encodeBits([1, 0, 1, 0]));
  assert.equal(unionCovered([], 3), "3");
  assert.throws(() => unionCovered([encodeBits([1, 0])], 3), /2 bits, expected 3/);
});

test("T20 report: buildCoverageReport gives a valid coverage/1 with counts", () => {
  const sp = spliceCoverage("function a() {}\nfunction b() { return () => 1; }\n");
  const c = buildCoverageReport({ originalSha256: SHA, map: sp.map, covered: [encodeBits([1, 0, 0]), encodeBits([0, 0, 1])], hbcFunctionCount: null });
  assert.deepEqual(validateCoverage(c), []);
  assert.deepEqual({ functionCount: c.functionCount, covered: c.covered, hbc: c.hbcFunctionCount }, { functionCount: 3, covered: "0,1,1,1", hbc: null });
  assert.deepEqual(coverageCounts(c), { covered: 2, total: 3, hbcCovered: null, hbcTotal: null });
});

test("T20 report: decompiled .hbc original: every fn#K line maps its function to HBC index K", () => {
  const bytes = readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "01-if-else-chain", "v96.hbc"));
  const d = decompile(new Uint8Array(bytes));
  const sp = spliceCoverage(d.code);
  const ids = hbcFunctionIds(d.code, sp.sites);
  assert.equal(ids.length, sp.sites.length);
  const mapped = ids.filter((x): x is number => x !== null);
  assert.deepEqual([...mapped].sort((a, b) => a - b), d.module.functions.map((_, i) => i), "each HBC function exactly once");
  const check = sp.sites.findIndex((s) => s.name === "check");
  assert.equal(ids[check], 1);
  // helpers the decompiler adds (the declareGlobal wrapper) have no HBC function
  assert.ok(ids.some((x) => x === null));
  assert.throws(() => withHbcIds(sp.map, ids.slice(1)), /HBC ids for/);
  const map = withHbcIds(sp.map, ids);
  const c = buildCoverageReport({ originalSha256: SHA, map, covered: [encodeBits(map.map((f) => (f.hbcFunctionId === 1 || f.hbcFunctionId === null ? 1 : 0)))], hbcFunctionCount: d.module.functions.length });
  assert.deepEqual(validateCoverage(c), []);
  assert.deepEqual(coverageCounts(c), { covered: ids.filter((x) => x === 1 || x === null).length, total: ids.length, hbcCovered: 1, hbcTotal: d.module.functions.length });
});

test("T20 report: hbcFunctionIds reads only the line right after a body's brace, never a nested one", () => {
  const src = "function w() { var f = function () {\n  // fn#3 \"inner\"\n  return 1; }; }\nfunction g() {\n  // fn#0 \"global\" (global)\n}\nvar s = \"{ // fn#9 \";\n"
    + "var e = (a = {\n  // fn#5 \"x\"\n}) => 0;\n";
  const sp = spliceCoverage(src);
  assert.deepEqual(hbcFunctionIds(src, sp.sites), [null, 3, 0, null], "expression-bodied arrows have no fn# line");
});

// ---- self-check on synthetic traces ----
const seg = (op: string): CrawlRecord[] => [{ k: "native", fn: "ui.x", args: [] } as unknown as CrawlRecord, { k: "log", level: "log", args: [op] } as unknown as CrawlRecord];
const trace = (...xs: CrawlRecord[][]): CrawlRecord[] => [...xs.flat(), { k: "end" } as CrawlRecord];

test("T20 self-check: same trace (crawl.cov ignored) is clean; any difference is instrumentation-leak", () => {
  const base = { id: "s", arch: "paper" as const, actions: [] };
  const a = trace(seg("one"));
  const clean = selfCheck({ ...base, original: a, instrumented: [...a.slice(0, -1), cov([1]), { k: "end" } as CrawlRecord] });
  assert.equal(clean.status, "clean");
  assert.equal(clean.divergence, null);
  const leak = selfCheck({ ...base, original: a, instrumented: trace([{ k: "native", fn: "Foo.bar", args: [1] } as unknown as CrawlRecord]) });
  assert.equal(leak.status, "instrumentation-leak");
  assert.equal(leak.result.verdict, "INCONCLUSIVE");
  assert.equal(leak.result.reason, "instrumentation-leak");
  assert.notEqual(leak.divergence, null);
  // an original carrying a counter dump is a caller error (it must be the uninstrumented run)
  assert.throws(() => selfCheck({ ...base, original: [cov([1])], instrumented: a }), /uninstrumented/);
});

test("T20 self-check: a side without a run is unchecked, never clean; withSelfCheck sets the reason only on a leak", () => {
  const a = trace(seg("one"));
  const un = selfCheck({ id: "s", arch: "paper", actions: [], original: null, instrumented: a });
  assert.equal(un.status, "unchecked");
  const input = { id: "s", arch: "paper" as const, actions: [], a, b: a };
  assert.equal(withSelfCheck(input, un), input);
  const leak = selfCheck({ id: "s", arch: "paper", actions: [], original: a, instrumented: trace([{ k: "native", fn: "X.y", args: [] } as unknown as CrawlRecord]) });
  assert.equal(withSelfCheck(input, leak).reason, "instrumentation-leak");
  assert.equal(withSelfCheck({ ...input, reason: "boot-throw" }, leak).reason, "boot-throw", "an earlier reason stays");
});
