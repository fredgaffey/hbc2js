// Regression: round-trip residual cause C (docs/e2e/ROUNDTRIP-RESIDUAL-1213.md,
// rtclass-1213). Babel's runtime helpers (`_interopRequireWildcard`,
// `_objectWithoutPropertiesLoose`, `_extends`) write `for (k in o) if (…) {…}`:
// the guard's false arm jumps straight back to the loop head, which the
// structurer prints as a second `continue L` — and spec 21 §4 P2 refused any
// loop with more than one `continue`, so the loop fell through to the
// `__hbc_pnames`/`__hbc_nextPName` helpers. Fixture 950 holds those helper
// bodies verbatim plus a loop with a source `continue`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { hbc2jsDecompiler, runTier } from "../../../src/harness/tiers.ts";

const FIXTURE = "950-for-in-babel-helpers";
const VERSIONS = ["v84", "v94", "v96", "v98", "v99"];
const decompiled = (version: string): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", FIXTURE, `${version}.hbc`))), { moduleName: "x" }).code;
const forInHeads = (code: string): number => (code.match(/\bfor\s*\((?:const|let|var)\s+[A-Za-z_$][\w$]*\s+in\s/g) ?? []).length;
const callSites = (code: string, helper: string): number =>
  (code.match(new RegExp(`${helper}\\(`, "g")) ?? []).length - (code.match(new RegExp(`function\\s+${helper}\\(`, "g")) ?? []).length;

test("rtclass-1213 cause C: Babel-helper for-in loops (multi-continue body) are recovered at every version", () => {
  for (const v of VERSIONS) {
    const code = decompiled(v);
    assert.equal(callSites(code, "__hbc_pnames"), 0, `${v}: a GetPNameList helper call survived`);
    assert.equal(callSites(code, "__hbc_nextPName"), 0, `${v}: a GetNextPName helper call survived`);
    // Four source loops; the `__hbc_pnames` helper's own `for (var k in …)` is
    // only emitted when a call site needs it, so with zero call sites the
    // count is exactly the source's.
    assert.equal(forInHeads(code), 4, `${v}: expected 4 for-in heads`);
  }
});

test("rtclass-1213 cause C: fixture 950 passes the equivalence oracle (T2) at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIXTURE] });
  assert.deepEqual(report.results.filter((r) => r.verdict !== "PASS").map((r) => `${r.fixture.name}: ${r.verdict}`), []);
  assert.ok(report.summary.pass >= 5, `expected the fixture to run at all 5 versions, got ${report.summary.pass}`);
});
