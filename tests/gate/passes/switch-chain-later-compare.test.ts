// hunte-1214: switch-chain dropped a case-constant temp store (`r = 1`) as
// "fed only to compares" when a LATER compare against the same discriminant,
// outside the chain being raised (a second switch, or an `if (d === 1)`,
// reusing the register without a new store), reads it. Only the raised
// chain's own compares consume the store. Fixture 1180.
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
const store = (t: string, v: string): Stmt => ({ k: "expr", expr: { k: "assign", target: id(t), value: lit(v) } } as Stmt);
const brk = (label: string | null): Stmt => ({ k: "break", label });
const eq = (l: string, r: string, then: Stmt[]): Stmt => ({ k: "if", test: { k: "bin", op: "===", left: id(l), right: id(r) }, then, else: [] });
const ctxFor = (fnBody: readonly Stmt[]): PassContext => ({ analysis: null as never, functionIndex: 0, cfg: null as never, hbcVersion: 96, layoutClass: "hbc96" as never, diagnostic: () => {}, applied: [], fnBody } as PassContext);

test("hunte-1214: a case-constant temp re-read by a later compare against the discriminant is live", () => {
  // L0: { r2 = 1; if (r2 === r1) { x(); break L0; } r3 = 2; if (r3 === r1) { y(); break L0; } z(); }
  // if (r2 === r1) { w(); }   <- outside the chain, reads the stored 1
  const site: Stmt[] = [store("r2", "1"), eq("r2", "r1", [ex("x"), brk("L0")]), store("r3", "2"), eq("r3", "r1", [ex("y"), brk("L0")]), ex("z")];
  const later = eq("r2", "r1", [ex("w")]);
  const fnBody: Stmt[] = [{ k: "labeled", label: "L0", body: site } as Stmt, later];
  // the miscompile: both stores gone, the later compare still reads r2
  const dropped: Stmt[] = [{ k: "switch", disc: id("r1"), cases: [{ test: lit("1"), body: [ex("x"), brk("L0")] }, { test: lit("2"), body: [ex("y"), brk("L0")] }, { test: null, body: [ex("z")] }] }];
  assert.equal(switchChain.check(site, dropped, ctxFor(fnBody)).ok, false);
  const m = switchChain.match(site, ctxFor(fnBody));
  if (m !== null) {
    const after = switchChain.rewrite(m, ctxFor(fnBody));
    if (switchChain.check(site, after, ctxFor(fnBody)).ok) assert.ok(JSON.stringify(after).includes('"target":{"k":"ident","name":"r2"}'), "an accepted raise keeps the r2 store");
  }
});

test("hunte-1214: fixture 1180 decompiles to code with the source's output at every version", () => {
  const dir = join(repoRoot(), "tests/fixtures/constructs/1180-switch-chain-temp-later-compare");
  const expected = readFileSync(join(dir, "expected.txt"), "utf8");
  for (const v of [84, 94, 96, 98, 99]) {
    const { code } = decompile(readFileSync(join(dir, `v${v}.hbc`)), { resolveV98Ambiguity: true, moduleName: "1180" });
    const lines: string[] = [];
    runInNewContext(code, { print: (...a: unknown[]) => lines.push(a.map(String).join(" ")), Object });
    assert.equal(lines.join("\n") + "\n", expected, `v${v}`);
  }
});
