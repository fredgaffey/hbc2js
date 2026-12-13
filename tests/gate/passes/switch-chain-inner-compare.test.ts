// hunt4-1214: switch-chain dropped a case-constant temp store (`r = 1`) as
// "fed only to compares" when a compare inside a case arm reads the temp
// against something other than the discriminant (an inner switch on another
// variable reusing the same constant). Fixture 1030.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import type { Stmt } from "../../../src/passes/ast.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { switchChain } from "../../../src/passes/switch-chain/index.ts";

const id = (name: string) => ({ k: "ident" as const, name });
const lit = (text: string) => ({ k: "lit" as const, text });
const ex = (name: string): Stmt => ({ k: "expr", expr: { k: "call", callee: id(name), args: [] } });
const brk = (label: string | null): Stmt => ({ k: "break", label });
const eq = (l: string, r: string, then: Stmt[]): Stmt => ({ k: "if", test: { k: "bin", op: "===", left: id(l), right: id(r) }, then, else: [] });
const ctxFor = (fnBody: readonly Stmt[]): PassContext => ({ analysis: null as never, functionIndex: 0, cfg: null as never, hbcVersion: 96, layoutClass: "hbc96" as never, diagnostic: () => {}, applied: [], fnBody } as PassContext);

test("hunt4-1214: a case-constant temp compared against a non-discriminant inside an arm is a live read", () => {
  // r2 = 1; if (r2 === r1) { if (r2 === a2) { x(); break L0; } y(); break L0; } z(); break L0;
  const before: Stmt[] = [{ k: "expr", expr: { k: "assign", target: id("r2"), value: lit("1") } } as Stmt, eq("r2", "r1", [eq("r2", "a2", [ex("x"), brk("L0")]), ex("y"), brk("L0")]), ex("z"), brk("L0")];
  // the miscompile: the store is gone but the inner compare still reads r2
  const dropped: Stmt[] = [{ k: "switch", disc: id("r1"), cases: [{ test: lit("1"), body: [eq("r2", "a2", [ex("x"), brk("L0")]), ex("y"), brk("L0")] }, { test: null, body: [ex("z"), brk("L0")] }] }];
  assert.equal(switchChain.check(before, dropped, ctxFor(before)).ok, false);
  const m = switchChain.match(before, ctxFor(before));
  if (m !== null) {
    const after = switchChain.rewrite(m, ctxFor(before));
    if (switchChain.check(before, after, ctxFor(before)).ok) assert.ok(JSON.stringify(after).includes('"target":{"k":"ident","name":"r2"}'), "an accepted raise keeps the r2 store");
  }
});

test("hunt4-1214: fixture 1030 decompiles to code with the source's output at every version", () => {
  const dir = join(repoRoot(), "tests/fixtures/constructs/1030-switch-chain-temp-inner-compare");
  const expected = readFileSync(join(dir, "expected.txt"), "utf8");
  for (const v of [84, 94, 96, 98, 99]) {
    const { code } = decompile(readFileSync(join(dir, `v${v}.hbc`)), { resolveV98Ambiguity: true, moduleName: "1030" });
    const lines: string[] = [];
    runInNewContext(code, { print: (...a: unknown[]) => lines.push(a.map(String).join(" ")), Object });
    assert.equal(lines.join("\n") + "\n", expected, `v${v}`);
  }
});
