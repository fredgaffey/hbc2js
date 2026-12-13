// app-fuzz seed 1102 (fuzz-1130, cluster app-fuzz:wrong-value:genCfg): expr-rebuild
// folded a register def into the test of a following loop whose *body* redefines
// that register. The test of a do-while runs after its body (and a while/for test
// re-runs after it), so it never reads the folded value on its own: fixture 550's
// inner `do { ... } while (b < 3)` printed as `while (_e1_5 < 3)` at v98/v99.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTier, hbc2jsDecompiler } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";
import { classifySite } from "../../../src/passes/expr-rebuild/match.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { bin, id } from "../../../src/emit/ast.ts";

const FIXTURE = "550-do-while-test-fold-past-body-def";

test("fuzz-1130 s1102: fixture 550 is T2 PASS at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIXTURE], versions: [84, 94, 96, 98, 99] });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name} v${(r as { version?: number }).version ?? "?"}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.results.length >= 4, `only ${report.results.length} results`);
});

const set = (r: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(r), value } });
const lt = (r: string): Expr => bin("<", id(r), { k: "lit", text: "3" });

test("fuzz-1130 s1102: a def is never folded into the test of a loop whose body redefines it", () => {
  // r16 = _e1_5; do { r16 = _e2_5 } while (r16 < 3); r16 = r2   -- must stay as is
  for (const k of ["do-while", "while"] as const) {
    const loop = { k, body: [set("r16", id("_e2_5"))], test: lt("r16") } as unknown as Stmt;
    const list = [set("r16", id("_e1_5")), loop, set("r16", id("r2"))];
    const res = classifySite(list, list, 0, "r16", id("_e1_5"));
    assert.equal(res.ok, false, `${k}: ${JSON.stringify(res)}`);
  }
});

test("fuzz-1130 s1102: a body that leaves the register alone still folds (do-while)", () => {
  const loop = { k: "do-while", body: [set("r9", id("_e2_5"))], test: lt("r16") } as unknown as Stmt;
  const list = [set("r16", id("_e1_5")), loop, set("r16", id("r2"))];
  assert.equal(classifySite(list, list, 0, "r16", id("_e1_5")).ok, true);
});
