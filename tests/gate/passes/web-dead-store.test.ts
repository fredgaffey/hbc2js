// web-dead-store (docs/specs/passes/35-web-dead-store.md, catalogue R19):
// ladder census 2026-11-30 -- `template-literal` folded the call, but its
// callee spill `concat = __hbc_HermesInternal.concat` and chunk-string loads
// stayed behind because the frame reuses the register number, so the
// whole-register dead-store test of R18 could not prove them dead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { analyzeWebDeadStores } from "../../../src/passes/web-dead-store/match.ts";
import { runTier, hbc2jsDecompiler } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";

const FIXTURE = "640-template-dead-spill-reused-reg";
const code = (v: number): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", FIXTURE, `v${v}.hbc`))), { moduleName: FIXTURE, resolveV98Ambiguity: true }).code;
const fnText = (out: string, name: string): string => {
  const i = out.indexOf(`function ${name}(`);
  const j = out.indexOf("\n    function ", i + 1);
  return out.slice(i, j < 0 ? undefined : j);
};

test("census-1130: fixture 640 leaves no dead spill or chunk store beside a folded template", () => {
  for (const v of [84, 94, 96, 98, 99]) {
    const out = code(v);
    for (const f of ["describe", "blobUrl", "label"]) {
      const body = fnText(out, f);
      assert.ok(body.includes("`"), `v${v} ${f}: template not folded:\n${body}`);
      assert.ok(!body.includes("__hbc_HermesInternal"), `v${v} ${f}: dead spill left:\n${body}`);
    }
    assert.doesNotMatch(fnText(out, "describe"), /= " values \.\.\. \]";|= "\[ \.\.\. array with ";/, `v${v} describe: dead chunk store left`);
    assert.match(fnText(out, "touch"), /\.concat;/, `v${v} touch lost its getter read`);
  }
});

test("census-1130: fixture 640 is T2 PASS at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIXTURE], versions: [84, 94, 96, 98, 99] });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.results.length >= 5, `only ${report.results.map((r) => r.fixture.name).join(",")} ran`);
});

// --- hand-built sites -----------------------------------------------------------
const set = (r: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(r), value } });
const init = (r: string, value: Expr): Stmt => ({ k: "init", kind: "let", name: r, value }) as unknown as Stmt;
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const HI = id("__hbc_HermesInternal");
const ret = (e: Expr): Stmt => ({ k: "return", arg: e });
const deleted = (body: readonly Stmt[]): number[] => {
  const a = analyzeWebDeadStores(body);
  return body.map((s, i) => (a.deadStores.has(s) ? i : -1)).filter((i) => i >= 0);
};

test("census-1130: unread literal and shim stores go, read ones stay", () => {
  assert.deepEqual(deleted([set("r3_4", lit('" ]"')), set("r1_2", member(HI, "concat")), ret(id("a1"))]), [0, 1]);
  assert.deepEqual(deleted([set("r2", HI), set("r2_3", member(id("r2"), "concat")), ret(id("a1"))]), [0, 1]);
  assert.deepEqual(deleted([set("r3_4", lit("1")), ret(id("r3_4"))]), []);
  // a later read anywhere in the frame (even after a reuse) keeps the store
  assert.deepEqual(deleted([set("r3", lit("1")), set("r3", lit("2")), ret(id("r3"))]), []);
});

test("census-1130: only effect-free values, only register names, init only as sole write", () => {
  assert.deepEqual(deleted([set("r2", member(id("a1"), "concat")), ret(id("a2"))]), []);
  assert.deepEqual(deleted([set("r2", id("a1")), ret(id("a2"))]), []);
  assert.deepEqual(deleted([set("obj", lit("1")), ret(id("a2"))]), []);
  assert.deepEqual(deleted([set("r2", member(id("HermesInternal"), "concat")), ret(id("a2"))]), []);
  assert.deepEqual(deleted([init("r4", lit("1")), ret(id("a2"))]), [0]);
  // the declaring init stays while a surviving write still needs it ...
  assert.deepEqual(deleted([init("r4", lit("1")), set("r4", id("a1")), ret(id("a2"))]), []);
  // ... and goes once the fixed point has deleted every other write
  assert.deepEqual(deleted([init("r4", lit("1")), set("r4", lit("2")), ret(id("a2"))]), [0, 1]);
});

test("census-1130: a read in the generator resume closure keeps the store; a nested function is never entered", () => {
  const resume: Stmt = { k: "return", arg: { k: "func", name: null, params: [], body: [ret(id("r5"))], sameFrame: true } } as unknown as Stmt;
  assert.deepEqual(deleted([set("r5", lit("1")), resume]), []);
  const inner: Stmt[] = [set("r1", lit("1")), ret(id("a1"))];
  const nested: Stmt = { k: "expr", expr: { k: "func", name: null, params: [], body: inner } } as unknown as Stmt;
  const a = analyzeWebDeadStores([nested, ret(id("a1"))]);
  assert.equal(a.deadStores.size, 0);
});
