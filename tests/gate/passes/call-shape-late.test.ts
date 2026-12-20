// docs/specs/passes/04-call-shape.md §4 R3k — call-shape-late, the stage-B
// rerun of call-shape after reg-split. Before reg-split a `this` register
// hermesc also uses for scratch carries one name across every live range, so
// R3h's census (every write `undefined`) refuses and the call stays
// `Reflect.apply(f, rN, [...])`. After the split the call's own web is
// written only `undefined` and the unchanged rule folds it. Measured
// (Reflect.apply in output): rn-template 1147 -> 375, react-navigation
// 4374 -> 3652.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { hbc2jsDecompiler, runTier } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";
import { REGISTRY, callShapeLate } from "../../../src/passes/registry.ts";
import { runRung, snapshotBefore } from "../../support/rung.ts";
import { check } from "../../../src/passes/call-shape/check.ts";
import { match } from "../../../src/passes/call-shape/match.ts";
import { rewrite } from "../../../src/passes/call-shape/rewrite.ts";

const FIX = "660-call-shape-late";
const bytes = (v: number) => new Uint8Array(readFileSync(join(repoRoot(), "tests/fixtures/constructs", FIX, `v${v}.hbc`)));
const applies = (code: string) => (code.match(/Reflect\.apply\(/g) ?? []).length;

test(`${FIX}: call-shape alone leaves Reflect.apply on a reused this-register, and call-shape-late alone folds it (v84/v94/v96)`, () => {
  for (const v of [84, 94, 96]) {
    // The exact tree the ladder hands the rung: every earlier rung applied, no later one.
    const p = snapshotBefore("call-shape-late", { construct: FIX, v });
    assert.ok(applies(p.text) > 0, `v${v}: fixture no longer reproduces:\n${p.text}`);
    const r = runRung(p);
    assert.ok(r.fired, `v${v}: call-shape-late did not fire`);
    assert.equal(applies(r.text), 0, `v${v}:\n${r.text}`);
  }
});

test(`${FIX}: no Reflect.apply survives with call-shape-late (all versions)`, () => {
  for (const v of [84, 94, 96, 98, 99]) {
    const code = decompile(bytes(v), { moduleName: FIX }).code;
    assert.equal(applies(code), 0, `v${v}:\n${code}`);
  }
});

test(`${FIX}: PASS against the trace oracle`, async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIX] });
  assert.deepEqual(report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => r.fixture.name), []);
  assert.ok(report.summary.pass >= 3);
});

test("call-shape-late reuses call-shape's own match/rewrite/check and runs after reg-split", () => {
  assert.equal(callShapeLate.match, match);
  assert.equal(callShapeLate.rewrite, rewrite);
  assert.equal(callShapeLate.check, check);
  assert.equal(callShapeLate.rerunOf, "call-shape");
  const names = REGISTRY.map((p) => p.name);
  const at = names.indexOf("call-shape-late");
  assert.ok(at > names.indexOf("reg-split") && at > names.indexOf("call-shape"), names.join(","));
  assert.ok(at < names.indexOf("var-naming"), names.join(","));
});
