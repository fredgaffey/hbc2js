// Findings row 14: a class nested in an object literal (`{ X: class X {...} }`)
// whose constructor class-recover does not raise was printed as a plain
// `function X`, observably not a class (callable without `new`, writable
// `prototype`, the trace's `[fn]` vs `[class]`). The emitter's classCtor
// fallback (fixture 1500, print.ts `ctorOnlyClass`) now prints it as a class
// expression. The T2 verdict alone is not enough here: it reported PASS while
// the trace detail said "traces diverge at record 2", so the detail is pinned.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTier, hbc2jsDecompiler } from "../../../src/harness/tiers.ts";

const FIXTURES = ["1813-public-field-decl-ctor-local-method", "1970-objlit-nested-class-ctor-observable"];

test("findings row 14: 1813 / 1970 trace-equivalent at v98 and v99 (no divergence in the detail)", async () => {
  const r = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, versions: [98, 99], only: FIXTURES, concurrency: 1 });
  assert.equal(r.results.length, 4);
  for (const x of r.results) {
    const trace = x.oracles.find((o) => o.oracle === "trace");
    assert.equal(x.verdict, "PASS", x.fixture.name);
    assert.ok(trace !== undefined && !/diverge|different lengths/.test(String(trace.detail ?? "")), `${x.fixture.name}: ${String(trace?.detail)}`);
  }
});
