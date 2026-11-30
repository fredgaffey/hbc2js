// docs/specs/passes/06-label-clean.md §9 — label-clean-late, the stage-B
// rerun of L1/L2 for labels a stage-B rung (optional-chain, destructure, …)
// left unused or used only by a tail break. Measured before this rung on
// react-navigation: 1718 unused + 536 tail-only of 22379 labelled blocks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { hbc2jsDecompiler, runTier } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";
import type { Stmt } from "../../../src/emit/ast.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { match } from "../../../src/passes/label-clean-late/match.ts";
import { rewrite } from "../../../src/passes/label-clean-late/rewrite.ts";
import { check } from "../../../src/passes/label-clean-late/check.ts";

const FIX = "650-label-clean-late";
// A label nested inside a block whose own label is still needed: the list
// handed to the checker holds a `break` to that outer label (found
// 2026-11-30 classifying react-navigation's 1034 survivors: 883 were this).
const NESTED = "651-label-clean-late-nested";
const ctx = { functionIndex: 0, hbcVersion: 94, applied: [], diagnostic: () => {} } as unknown as PassContext;
const id = (name: string) => ({ k: "id", name }) as const;
const ex = (name: string): Stmt => ({ k: "expr", expr: { k: "call", callee: id(name), args: [] } }) as unknown as Stmt;
const brk = (label: string): Stmt => ({ k: "break", label });

/** `Ln: {` blocks in printed code whose label is unreferenced or referenced only by a final `break`. */
function trivialLabels(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/(L\d+): \{/g)) {
    let d = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < code.length && d > 0) {
      if (code[i] === "{") d++;
      else if (code[i] === "}") d--;
      i++;
    }
    const body = code.slice(start, i - 1);
    const uses = [...body.matchAll(new RegExp(`\\b(?:break|continue) ${m[1]};`, "g"))].length;
    if (uses === 0 || (uses === 1 && new RegExp(`break ${m[1]};\\s*$`).test(body))) out.push(m[1]!);
  }
  return out;
}

for (const fix of [FIX, NESTED]) {
  test(`${fix}: no unused or tail-only labelled block survives stage B (all versions)`, () => {
    for (const v of [84, 94, 96, 98, 99]) {
      const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests/fixtures/constructs", fix, `v${v}.hbc`)));
      const code = decompile(bytes, { moduleName: fix }).code;
      assert.deepEqual(trivialLabels(code), [], `v${v}:\n${code}`);
    }
  });

  test(`${fix}: PASS against the trace oracle`, async () => {
    const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [fix] });
    assert.deepEqual(report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => r.fixture.name), []);
    assert.ok(report.summary.pass >= 3);
  });
}

test("nested: the list holds a break to an enclosing label; the checker judges it in that context", () => {
  const ifBrk: Stmt = { k: "if", test: id("t"), then: [brk("L0")], else: [] } as unknown as Stmt;
  const list: readonly Stmt[] = [ifBrk, { k: "labeled", label: "L1", body: [ex("b")] }, ex("c")];
  const m = match(list, ctx);
  assert.equal(m?.data.rule, "L1");
  const out = rewrite(m!, ctx);
  assert.deepEqual(out, [ifBrk, ex("b"), ex("c")]);
  assert.deepEqual(check(list, out, ctx), { ok: true });
  // ... but a rewrite that leaves a break to a label it removed is still refused.
  const own: readonly Stmt[] = [{ k: "labeled", label: "L1", body: [ex("b")] }];
  assert.equal(check(own, [brk("L1")], ctx).ok, false);
});

test("L1: an unused label is unwrapped; the checker accepts it; fixed point", () => {
  const list: readonly Stmt[] = [ex("a"), { k: "labeled", label: "L0", body: [ex("b"), ex("c")] }, ex("d")];
  const m = match(list, ctx);
  assert.ok(m);
  assert.equal(m.data.rule, "L1");
  const out = rewrite(m, ctx);
  assert.deepEqual(out, [ex("a"), ex("b"), ex("c"), ex("d")]);
  assert.deepEqual(check(list, out, ctx), { ok: true });
  assert.equal(match(out, ctx), null);
});

test("L2: tail breaks (also through if arms) are deleted", () => {
  const body: Stmt[] = [ex("b"), { k: "if", test: id("t"), then: [ex("c"), brk("L0")], else: [] } as unknown as Stmt];
  const list: readonly Stmt[] = [{ k: "labeled", label: "L0", body }, ex("d")];
  const m = match(list, ctx);
  assert.equal(m?.data.rule, "L2");
  const out = rewrite(m!, ctx);
  assert.deepEqual(out, [ex("b"), { k: "if", test: id("t"), then: [ex("c")], else: [] }, ex("d")]);
  assert.deepEqual(check(list, out, ctx), { ok: true });
});

test("refusals: a non-tail break, a continue, a block-scoped declaration", () => {
  const nonTail: readonly Stmt[] = [{ k: "labeled", label: "L0", body: [{ k: "if", test: id("t"), then: [brk("L0")], else: [] } as unknown as Stmt, ex("b")] }];
  assert.equal(match(nonTail, ctx), null);
  const cont: readonly Stmt[] = [{ k: "labeled", label: "L0", body: [{ k: "continue", label: "L0" }] }];
  assert.equal(match(cont, ctx), null);
  const scoped: readonly Stmt[] = [{ k: "labeled", label: "L0", body: [{ k: "init", kind: "let", name: "x", value: id("y") } as unknown as Stmt] }];
  const reasons: string[] = [];
  assert.equal(match(scoped, { ...ctx, refuse: (_n: unknown, r: string) => reasons.push(r) } as PassContext), null);
  assert.deepEqual(reasons, ["scoped-declaration"]);
});

test("checker refuses a rewrite that kept a non-tail break or dropped a statement", () => {
  const list: readonly Stmt[] = [{ k: "labeled", label: "L0", body: [{ k: "if", test: id("t"), then: [brk("L0")], else: [] } as unknown as Stmt, ex("b")] }, ex("d")];
  assert.equal(check(list, [{ k: "if", test: id("t"), then: [brk("L0")], else: [] } as unknown as Stmt, ex("b"), ex("d")], ctx).ok, false);
  assert.equal(check(list, [ex("d")], ctx).ok, false);
  const ok: readonly Stmt[] = [{ k: "labeled", label: "L0", body: [ex("b")] }, ex("d")];
  assert.equal(check(ok, [ex("b")], ctx).ok, false);
});
