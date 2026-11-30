// switch-chain (docs/specs/passes/10-switch-raise.md section 4a, S2): the
// `JStrictEqual` compare chain hermesc emits for a sparse/small/string
// `switch` (catalogue row 6) raised back to `switch` on the AST. Red before
// this rung: 09/10/540 printed labelled-block nests of `if (K === d)` at every
// version. Assertions are rung-owned properties (switch count, no labelled
// break left, no compare chain left), the trace oracle under the Hermes VM,
// and checker refusals on hand-built unsound rewrites.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { hbc2jsDecompiler, runTier } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";
import type { Stmt } from "../../../src/passes/ast.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { switchChain } from "../../../src/passes/switch-chain/index.ts";

const VERSIONS = [84, 94, 96, 98, 99];
const fixture = (name: string, file: string): Uint8Array => readFileSync(join(repoRoot(), "tests/fixtures/constructs", name, file));
const run = (name: string, v: number, on: boolean): string =>
  decompile(fixture(name, `v${v}.hbc`), { resolveV98Ambiguity: true, moduleName: name, ...(on ? {} : { passes: { skip: ["switch-chain"] } }) }).code;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;
const CHAIN = /^\s*if \((?:\w+|"[^"]*"|-?\d[\w.]*) === \w+\) \{/gm;

test("09/10/540: compare chains become switch statements at every version", () => {
  // [fixture, source switch count]
  for (const [name, n] of [["09-switch-fallthrough", 1], ["10-switch-no-fallthrough", 1], ["540-switch-compare-chain", 8]] as const) {
    for (const v of VERSIONS) {
      const off = run(name, v, false);
      const on = run(name, v, true);
      assert.ok(count(on, /^\s*switch \(/gm) >= Math.min(n, count(off, /^\s*switch \(/gm) + 1), `${name} v${v}: no switch raised`);
      assert.ok(count(on, CHAIN) < count(off, CHAIN) || count(off, CHAIN) === 0, `${name} v${v}: compare chain left`);
      if (name !== "540-switch-compare-chain") {
        assert.equal(count(on, /^\s*switch \(/gm), 1, `${name} v${v}`);
        assert.equal(count(on, /break L\d+/g), 0, `${name} v${v}: labelled break left`);
      }
    }
  }
});

test("09: fall-through and a mid-list default survive as real case adjacency", () => {
  for (const v of VERSIONS) {
    const on = run("09-switch-fallthrough", v, true);
    assert.match(on, /case 1:\n\s*case 2:/, `v${v}`);
    assert.match(on, /default:\n[^\n]*"default-hit"[^\n]*\n\s*case 100:/, `v${v}: default does not fall into case 100`);
  }
});

test("09/10/540 stay PASS under the trace oracle with passes on", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: ["09-switch-fallthrough", "10-switch-no-fallthrough", "540-switch-compare-chain"], versions: VERSIONS });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.summary.pass >= 15, `only ${report.summary.pass} checks ran`);
});

// -- checker on hand-built lists ---------------------------------------------
const id = (name: string) => ({ k: "ident" as const, name });
const lit = (text: string) => ({ k: "lit" as const, text });
const ex = (name: string): Stmt => ({ k: "expr", expr: { k: "call", callee: id(name), args: [] } });
const brk = (label: string | null): Stmt => ({ k: "break", label });
const ifEq = (k: string, then: Stmt[], els: Stmt[] = []): Stmt => ({ k: "if", test: { k: "bin", op: "===", left: lit(k), right: id("r1") }, then, else: els });
const sw = (cases: { test: string | null; body: Stmt[] }[]): Stmt => ({ k: "switch", disc: id("r1"), cases: cases.map((c) => ({ test: c.test === null ? null : lit(c.test), body: c.body })) });
const ctxFor = (fnBody: readonly Stmt[]): PassContext => ({ analysis: null as never, functionIndex: 0, cfg: null as never, hbcVersion: 96, layoutClass: "hbc96" as never, diagnostic: () => {}, applied: [], fnBody } as PassContext);

test("C1 positive: an else-spine chain raises and the checker accepts it", () => {
  const before: Stmt[] = [ifEq("1", [ex("a")], [ifEq("2", [ex("b")], [ex("c")])]), ex("tail")];
  const m = switchChain.match(before, ctxFor(before));
  assert.ok(m !== null);
  const after = switchChain.rewrite(m, ctxFor(before));
  assert.equal(after[0]!.k, "switch");
  assert.equal(switchChain.check(before, after, ctxFor(before)).ok, true);
});

test("checker refuses: lost fall-through, reordered duplicate case, captured bare break, re-read after write", () => {
  const before: Stmt[] = [{ k: "labeled", label: "L1", body: [ifEq("1", [brk("L1")]), ifEq("2", [ex("b"), brk("L0")]), ex("c"), brk("L0")] }, ex("seg"), brk("L0")];
  const c = ctxFor(before);
  // case 1 must reach `seg`; an `after` where it exits does not.
  const lost: Stmt[] = [sw([{ test: "1", body: [] }, { test: "2", body: [ex("b"), brk("L0")] }, { test: null, body: [ex("c"), brk("L0")] }]), ex("seg"), brk("L0")];
  assert.equal(switchChain.check(before, lost, c).ok, false);
  const dup: Stmt[] = [ifEq("1", [ex("a"), brk("L0")]), ifEq("1", [ex("b"), brk("L0")]), ex("c")];
  const swapped: Stmt[] = [sw([{ test: "1", body: [ex("b"), brk("L0")] }, { test: "1", body: [ex("a"), brk("L0")] }, { test: null, body: [ex("c")] }])];
  assert.equal(switchChain.check(dup, swapped, ctxFor(dup)).ok, false);
  const bare: Stmt[] = [ifEq("1", [ex("a"), brk(null)]), ifEq("2", [ex("b"), brk("L0")]), ex("c")];
  assert.equal(switchChain.match(bare, ctxFor(bare)), null, "a bare break in an arm would be captured by the new switch");
  const write: Stmt[] = [ifEq("1", [ex("a"), brk("L0")]), { k: "expr", expr: { k: "assign", target: id("r1"), value: lit("2") } }, ifEq("2", [ex("b"), brk("L0")]), ex("c")];
  const merged: Stmt[] = [sw([{ test: "1", body: [ex("a"), brk("L0")] }, { test: "2", body: [ex("b"), brk("L0")] }, { test: null, body: [ex("c")] }])];
  assert.equal(switchChain.check(write, merged, ctxFor(write)).ok, false);
  assert.equal(switchChain.match(write, ctxFor(write)), null);
});
