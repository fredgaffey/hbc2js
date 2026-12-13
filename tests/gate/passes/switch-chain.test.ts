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

test("540: all 8 source switches raise, no labelled break left (inverted last link, store before an atom, jumping arm atom; BUGS 2026-11-30)", () => {
  for (const v of VERSIONS) {
    const all = run("540-switch-compare-chain", v, true);
    // cut at the module-level body (after the eight function declarations);
    // `_fn7` (the `get k` getter) is no anchor: since huntm-1214 it prints as
    // a name-only `var _fn7 = {"get k": function () {...}}["get k"]` at the top
    const end = all.indexOf("Object.prototype.hasOwnProperty.call(globalThis");
    assert.ok(end > 0, `540 v${v}: module-body anchor`);
    const on = all.slice(0, end);
    assert.equal(count(on, /^\s*switch \(/gm), 8, `540 v${v}: switches`);
    // `loop` keeps its for-loop entry guard `L0: { if (!(i < n)) break L0; do ... }`
    const lp = on.slice(on.indexOf("function loop("), on.indexOf("function nested("));
    assert.equal(count(on.replace(lp, ""), /break L\d+/g), 0, `540 v${v}: labelled break left`);
    assert.ok(count(lp, /break L\d+/g) <= 2, `540 v${v}: labelled break left in loop`);
  }
});

test("710: a case constant's register read again (own arm or a later arm) still raises; switch-1213, BUGS 2026-11-30", () => {
  const ANY_CHAIN = /^\s*if \((?:\w+|"[^"]*"|-?\d[\w.]*) [!=]== \w+\) \{/gm;
  for (const v of VERSIONS) {
    const all = run("710-switch-chain-live-temp", v, true);
    const on = all.slice(0, all.indexOf("hasOwnProperty"));
    assert.equal(count(on, /^\s*switch \(/gm), 3, `710 v${v}: switches`);
    assert.equal(count(on, ANY_CHAIN), 0, `710 v${v}: compare link left`);
    // `kind` keeps its ternary's `L1: { ... break L1; }`
    assert.equal(count(on.slice(0, on.indexOf("function kind(")), /break L\d+/g), 0, `710 v${v}: labelled break left`);
  }
});

/** Literal register stores in a switch arm that nothing reads before the
 *  same-indent line overwrites the register or returns (text-level scan of
 *  printed output; reads at a deeper indent count as reads). */
function deadArmStores(fnText: string): string[] {
  const lines = fnText.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(r\d+(?:_\d+)?) = -?\d+;$/.exec(lines[i]!);
    if (m === null || !/^\s*(case .*|default):$/.test(lines.slice(0, i).reverse().find((l) => l.length - l.trimStart().length < m[1]!.length) ?? "")) continue;
    const t = m[2]!;
    const mention = new RegExp(`\\b${t}\\b`);
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      const ind = l.length - l.trimStart().length;
      if (ind < m[1]!.length) break;
      if (ind === m[1]!.length && l.trimStart().startsWith(`${t} = `) && !mention.test(l.trimStart().slice(t.length + 3))) { out.push(lines[i]!.trim()); break; }
      if (mention.test(l)) break;
      if (ind === m[1]!.length && /^\s*(return|throw)\b/.test(l)) { out.push(lines[i]!.trim()); break; }
    }
  }
  return out;
}

test("820: carried case-constant stores dead in their arm are dropped, live ones kept; a property re-read per link stays an if chain; switch2-1213, BUGS 2026-11-30", () => {
  for (const v of VERSIONS) {
    const all = run("820-switch-chain-dead-carry", v, true);
    const on = all.slice(0, all.indexOf("hasOwnProperty"));
    const fns = on.slice(on.indexOf("function mask("), on.indexOf("function platform("));
    assert.equal(count(fns, /^\s*switch \(/gm), 2, `820 v${v}: switches`);
    assert.deepEqual(deadArmStores(fns), [], `820 v${v}: dead carried store left`);
    const pf = on.slice(on.indexOf("function platform("), on.indexOf("function _fn4"));
    assert.equal(count(pf, /^\s*switch \(/gm), 0, `820 v${v}: property re-read raised`);
  }
  const work = run("710-switch-chain-live-temp", 84, true);
  assert.deepEqual(deadArmStores(work.slice(work.indexOf("function work("), work.indexOf("function kind("))), [], "710 v84 work");
});

test("821: a live case-constant temp under a try raises when no handler or later read sees it; switch2-1213, BUGS 2026-11-30", () => {
  for (const v of VERSIONS) {
    const all = run("821-switch-chain-try-temp", v, true);
    const on = all.slice(0, all.indexOf("hasOwnProperty"));
    const role = on.slice(on.indexOf("function role("), on.indexOf("function seen("));
    assert.equal(count(role, /^\s*switch \(/gm), 1, `821 v${v}: role switch`);
  }
});

test("09: fall-through and a mid-list default survive as real case adjacency", () => {
  for (const v of VERSIONS) {
    const on = run("09-switch-fallthrough", v, true);
    assert.match(on, /case 1:\n\s*case 2:/, `v${v}`);
    assert.match(on, /default:\n[^\n]*"default-hit"[^\n]*\n\s*case 100:/, `v${v}: default does not fall into case 100`);
  }
});

test("09/10/540/710/820/821 stay PASS under the trace oracle with passes on", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: ["09-switch-fallthrough", "10-switch-no-fallthrough", "540-switch-compare-chain", "710-switch-chain-live-temp", "820-switch-chain-dead-carry", "821-switch-chain-try-temp"], versions: VERSIONS });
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

// -- BUGS 2026-11-30 shapes: inverted last link, carried statements, live temps
const asg = (t: string, v: ReturnType<typeof lit> | ReturnType<typeof id>): Stmt => ({ k: "expr", expr: { k: "assign", target: id(t), value: v } });
const cmpT = (t: string, op: "===" | "!==", then: Stmt[]): Stmt => ({ k: "if", test: { k: "bin", op, left: id(t), right: id("r1") }, then, else: [] });

test("inverted last link: `if (K !== d) X; R` raises as case K: R / default: X", () => {
  const before: Stmt[] = [ifEq("1", [ex("a"), brk("L0")]), asg("r2", lit("2")), cmpT("r2", "!==", [brk("L0")]), ex("t"), brk("L0")];
  const m = switchChain.match(before, ctxFor(before));
  assert.ok(m !== null);
  const after = switchChain.rewrite(m, ctxFor(before));
  assert.equal(after.length, 1);
  assert.equal(switchChain.check(before, after, ctxFor(before)).ok, true);
  // the checker refuses the arms swapped
  const swapped: Stmt[] = [sw([{ test: "1", body: [ex("a"), brk("L0")] }, { test: "2", body: [brk("L0")] }, { test: null, body: [ex("t"), brk("L0")] }])];
  assert.equal(switchChain.check(before, swapped, ctxFor(before)).ok, false);
});

test("a statement between links is copied into every later arm; a live temp store is never dropped", () => {
  const before: Stmt[] = [ifEq("1", [ex("a"), brk("L0")]), asg("r2", lit("2")), ex("mid"), cmpT("r2", "===", [ex("b"), brk("L0")]), ex("c"), brk("L0")];
  const m = switchChain.match(before, ctxFor(before));
  assert.ok(m !== null);
  const after = switchChain.rewrite(m, ctxFor(before));
  assert.equal(switchChain.check(before, after, ctxFor(before)).ok, true);
  const dropped: Stmt[] = [sw([{ test: "1", body: [ex("a"), brk("L0")] }, { test: "2", body: [ex("b"), brk("L0")] }, { test: null, body: [ex("c"), brk("L0")] }])];
  assert.equal(switchChain.check(before, dropped, ctxFor(before)).ok, false, "`mid` must run on the 2 and default paths");
  // r2's literal reaches a later non-compare read: the store must stay, so it
  // is carried into case 2 and the default (switch-1213)
  const live: Stmt[] = [ifEq("1", [ex("a"), brk("L0")]), asg("r2", lit("2")), cmpT("r2", "===", [ex("b"), brk("L0")]), { k: "return", arg: id("r2") }];
  const lm = switchChain.match(live, ctxFor(live));
  assert.ok(lm !== null);
  const kept = switchChain.rewrite(lm, ctxFor(live));
  assert.equal(JSON.stringify(kept).split('"r2"').length - 1, 3, "store in case 2 and default, plus the read");
  assert.equal(switchChain.check(live, kept, ctxFor(live)).ok, true);
  const liveAfter: Stmt[] = [sw([{ test: "1", body: [ex("a"), brk("L0")] }, { test: "2", body: [ex("b"), brk("L0")] }, { test: null, body: [{ k: "return", arg: id("r2") }] }])];
  assert.equal(switchChain.check(live, liveAfter, ctxFor(live)).ok, false);
});

test("a live temp store moves into its own arm, but not under a try whose handler can read it (switch-1213)", () => {
  const site: Stmt[] = [ifEq("1", [ex("a"), brk("L0")]), asg("r2", lit("2")), cmpT("r2", "===", [{ k: "return", arg: id("r2") }]), ex("c"), brk("L0")];
  const m = switchChain.match(site, ctxFor(site));
  assert.ok(m !== null);
  const after = switchChain.rewrite(m, ctxFor(site));
  assert.equal(JSON.stringify(after).split('"r2"').length - 1, 2, "store only in case 2, plus its read");
  assert.equal(switchChain.check(site, after, ctxFor(site)).ok, true);
  // `c` may throw with r2 already 2 on the no-case path; the handler sees it
  const fn: Stmt[] = [{ k: "try", block: site, param: "e", handler: [{ k: "return", arg: id("r2") }] }];
  assert.equal(switchChain.check(site, after, ctxFor(fn)).ok, false);
  // a handler (and everything after the try) that never reads r2 cannot see
  // the moved store: the raise is sound under the try (switch2-1213)
  const quiet: Stmt[] = [{ k: "try", block: site, param: "e", handler: [ex("h"), { k: "return", arg: id("e") }] }, ex("after")];
  assert.equal(switchChain.check(site, after, ctxFor(quiet)).ok, true);
  // ...but not when the try sits in a loop (the site may run again)
  const looped: Stmt[] = [{ k: "while", label: null, test: id("q"), body: quiet }];
  assert.equal(switchChain.check(site, after, ctxFor(looped)).ok, false);
});

test("checker forks an opaque `if` that jumps inside the site instead of refusing it", () => {
  const before: Stmt[] = [{ k: "labeled", label: "L1", body: [ifEq("1", [{ k: "if", test: id("q"), then: [brk("L1")], else: [] }, ex("a"), brk("L0")]), ifEq("2", [ex("b"), brk("L0")]), brk("L1")] }, ex("seg"), brk("L0")];
  const good: Stmt[] = [sw([{ test: "1", body: [{ k: "if", test: id("q"), then: [ex("seg"), brk("L0")], else: [] }, ex("a"), brk("L0")] }, { test: "2", body: [ex("b"), brk("L0")] }, { test: null, body: [ex("seg"), brk("L0")] }])];
  assert.equal(switchChain.check(before, good, ctxFor(before)).ok, true);
  const bad: Stmt[] = [sw([{ test: "1", body: [{ k: "if", test: id("q"), then: [brk("L0")], else: [] }, ex("a"), brk("L0")] }, { test: "2", body: [ex("b"), brk("L0")] }, { test: null, body: [ex("seg"), brk("L0")] }])];
  assert.equal(switchChain.check(before, bad, ctxFor(before)).ok, false, "the q-true path skips `seg`");
});
