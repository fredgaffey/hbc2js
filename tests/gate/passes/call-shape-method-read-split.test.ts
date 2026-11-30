// docs/specs/passes/04-call-shape.md §9 R3e, widened 2026-11-30 (optmeth-1130):
// the method read `F = R.P` separated from its `Reflect.apply(F, R, [...])`
// is folded back into `R.P(...)` also when (1) the read is a declaration
// `let F = R.P` (reg-split's first write of a web) and (2) the call is the
// first effect of an `if` test, a `throw`, a `switch` discriminant, a store
// into a member, a computed key or a binary operator's left operand. Fixture
// 662 reads every method through a counting getter, so a fold that read the
// method twice or out of order would change the trace. The unit test pins the
// soundness gap found on the way: a register the call statement reads before
// the call must not be written by the statements R3e moves into the argument.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { hbc2jsDecompiler, runTier } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";
import { matchCondArg } from "../../../src/passes/call-shape/match.ts";

const FIX = "662-method-read-split";
const bytes = (v: number) => new Uint8Array(readFileSync(join(repoRoot(), "tests/fixtures/constructs", FIX, `v${v}.hbc`)));
const applies = (code: string) => (code.match(/Reflect\.apply\(/g) ?? []).length;

test(`${FIX}: no Reflect.apply survives (all versions)`, () => {
  for (const v of [84, 94, 96, 98, 99]) {
    const code = decompile(bytes(v), { moduleName: FIX }).code;
    // The one call whose receiver is not the callee's object (an IIFE-like
    // `makeWidths(...)(...)` with a frame-reused this register) is out of scope.
    const own = code.split("\n").filter((l) => /Reflect\.apply\(/.test(l) && !/makeWidths/.test(l)).join("\n");
    assert.equal(applies(own), 0, `v${v}:\n${code}`);
  }
});

test(`${FIX}: PASS against the trace oracle`, async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIX] });
  assert.deepEqual(report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => r.fixture.name), []);
  assert.ok(report.summary.pass >= 3);
});

const id = (name: string): Expr => ({ k: "ident", name }) as Expr;
const lit = (text: string): Expr => ({ k: "lit", text }) as Expr;
const assign = (t: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(t), value } }) as Stmt;
const reflectApply = (f: string, r: string, args: Expr[]): Expr => ({ k: "call", callee: { k: "member", obj: id("Reflect"), prop: lit("apply"), computed: false }, args: [id(f), id(r), { k: "array", elements: args }] }) as Expr;
const read = (r: string, p: string): Expr => ({ k: "member", obj: id(r), prop: lit(p), computed: false }) as Expr;

test("R3e refuses when the moved statements write a register the call statement reads before the call", () => {
  // r9 = r2.m; r4 = 1; r5 = r4 + Reflect.apply(r9, r2, [r3])
  // would become r5 = r4 + r2.m((r4 = 1, r3)): r4 read before its write.
  const list = [assign("r9", read("r2", "m")), assign("r4", lit("1")), assign("r5", { k: "bin", op: "+", left: id("r4"), right: reflectApply("r9", "r2", [id("r3")]) } as Expr)];
  assert.equal(matchCondArg(list, list), null);
});

test("R3e folds a `let F = R.P` read into an `if` test", () => {
  const list = [{ k: "init", kind: "let", name: "r4", value: read("r5", "has") } as Stmt, { k: "if", test: reflectApply("r4", "r5", [id("r0")]), then: [], else: [] } as Stmt];
  const site = matchCondArg(list, list);
  assert.ok(site?.splice !== undefined);
  assert.equal(site.splice.stmts.length, 1);
  const s = site.splice.stmts[0]!;
  assert.ok(s.k === "if" && s.test.k === "call" && s.test.callee.k === "member");
});
