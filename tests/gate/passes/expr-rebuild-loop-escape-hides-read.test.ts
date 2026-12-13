// gen3-1214 (exception-heavy random programs, seed 67): expr-rebuild deleted a
// hoisted constant (`r6 = 3`, a do-while bound; `r35 = 277`, a call argument)
// as dead. The scan of the loop body stopped at a `try` whose handler escapes
// (terminal `clear`), the loop turned that `clear` into "carry on", and a later
// top-level store after the loop was credited as the redefinition -- while the
// body, after the `try`, still read the register. HBC 84/94 lay nested
// try/finally out so that try-tail moves the read out of the guarded `try`.
// Fixture 1140.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTier, hbc2jsDecompiler } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";
import { classifySite } from "../../../src/passes/expr-rebuild/match.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id } from "../../../src/emit/ast.ts";

const FIXTURE = "1140-loop-try-escape-hides-entry-read";

test("gen3-1214 s67: fixture 1140 is T2 PASS at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIXTURE], versions: [84, 94, 96, 98, 99] });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name} v${(r as { version?: number }).version ?? "?"}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.results.length >= 4, `only ${report.results.length} results`);
});

const set = (r: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(r), value } });
const three: Expr = { k: "lit", text: "3" } as Expr;
const tryEscaping = (block: Stmt[], escape: Stmt): Stmt => ({ k: "try", block, handler: [escape] }) as unknown as Stmt;

test("gen3-1214 s67: a loop body read after an escaping try keeps the store live", () => {
  // r6 = 3; <loop> { try { r9 = r1 } catch { continue | break OUT } r5 = r6; } r6 = r2
  for (const k of ["while", "do-while"] as const) {
    for (const escape of [{ k: "continue" }, { k: "break", label: "OUT" }] as unknown as Stmt[]) {
      const loop = { k, test: id("r1"), body: [tryEscaping([set("r9", id("r1"))], escape), set("r5", id("r6"))] } as unknown as Stmt;
      const list = [set("r6", three), loop, set("r6", id("r2"))];
      const res = classifySite(list, list, 0, "r6", three);
      assert.equal(res.ok, false, `${k}/${JSON.stringify(escape)}: ${JSON.stringify(res)}`);
    }
  }
});

test("gen3-1214 s67: a try-block read after an escaping inner try keeps the store live", () => {
  // r6 = 3; try { try { r9 = r1 } catch { break OUT } r5 = r6; } catch { r6 = r4 } r6 = r2
  const inner = tryEscaping([set("r9", id("r1"))], { k: "break", label: "OUT" } as unknown as Stmt);
  const outer = { k: "try", block: [inner, set("r5", id("r6"))], handler: [set("r6", id("r4"))] } as unknown as Stmt;
  const list = [set("r6", three), outer, set("r6", id("r2"))];
  assert.equal(classifySite(list, list, 0, "r6", three).ok, false);
});

test("gen3-1214 s67: a loop that never reads the register still lets the store die", () => {
  const loop = { k: "while", test: id("r1"), body: [tryEscaping([set("r9", id("r1"))], { k: "continue" } as unknown as Stmt), set("r5", id("r7"))] } as unknown as Stmt;
  const list = [set("r6", three), loop, set("r6", id("r2"))];
  assert.equal(classifySite(list, list, 0, "r6", three).ok, true);
});
