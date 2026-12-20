// T08 / AT-13 (spec-ui-crawler §5.4): the coverage splicer inserts `__hbcCov(N);` / `(__hbcCov(N), <expr>)`
// by offset, never reprints, gives every function exactly one id, and does not change behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { spliceCoverage, unsplice } from "../../../src/crawl/coverage/splice.ts";

const KINDS = `// kinds fixture: "é 😀 ü" before any function, so offsets are UTF-16 code units
function decl(a) { return a + 1; }
var expr = function named() { return 2; };
var arrowExpr = (x) => x * 2;
var arrowObj = () => ({ k: 1 });
var arrowSeq = () => (0, 17);
var arrowBlock = (x) => { return x; };
var asyncArrow = async (x) => await x;
var obj = {
  m() { return 3; },
  get g() { return 4; },
  set s(v) { this._s = v; },
  *gen() { yield 5; },
  async am() { return 6; },
  async *ag() { yield 7; },
  arrowProp: () => 8,
  ["comp" + "uted"]() { return 9; },
  plain: function () { return 18; },
};
class Base { constructor() { this.b = 1; } }
class K extends Base {
  constructor() { super(); this.k = 2; }
  method() { return 10; }
  static st() { return 11; }
  get cg() { return 12; }
  set cs(v) { this._cs = v; }
  *cgen() { yield 13; }
  async cam() { return 14; }
  #priv() { return 15; }
  callPriv() { return this.#priv(); }
  field = () => 16;
}
function strictInner() { "use strict"; return typeof this; }
function strictNoSemi() { 'use strict'
  return typeof this; }
function sloppy() { return typeof this; }
function* topGen() { yield 1; yield 2; }
async function topAsync() { return "ta"; }
var expressionGenerator = function* () { yield 3; };
(async () => {
  var k = new K();
  print([decl(1), expr(), arrowExpr(3), JSON.stringify(arrowObj()), arrowSeq(), arrowBlock(4)].join(" "));
  print([obj.m(), obj.g, (obj.s = 1, obj._s), [...obj.gen()].join(), await obj.am(), obj.arrowProp(), obj.computed(), obj.plain()].join(" "));
  for await (var v of obj.ag()) print("ag " + v);
  print([k.b, k.k, k.method(), K.st(), k.cg, (k.cs = 2, k._cs), [...k.cgen()].join(), await k.cam(), k.callPriv(), k.field()].join(" "));
  print([strictInner(), strictNoSemi(), sloppy(), [...topGen()].join(), await topAsync(), [...expressionGenerator()].join(), await asyncArrow(5)].join(" "));
})().catch((e) => print("ERR " + e));
`;

function removeSpans(code: string, spans: readonly { start: number; end: number }[]): string {
  let out = "", at = 0;
  for (const s of [...spans].sort((a, b) => a.start - b.start)) { out += code.slice(at, s.start); at = s.end; }
  return out + code.slice(at);
}

async function run(src: string, cov?: Set<number>): Promise<string> {
  const lines: string[] = [];
  const print = (...a: unknown[]): void => { lines.push(a.map(String).join(" ")); };
  const ctx = createContext({ print, console: { log: print, error: print, warn: print }, setTimeout, clearTimeout,
    __hbcCov: (n: number) => { cov?.add(n); } });
  try { runInContext(src, ctx, { timeout: 5000 }); } catch (e) { lines.push(`THROW ${String(e)}`); }
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  return lines.join("\n");
}

test("AT-13: removing the inserted spans gives back the original bytes exactly", () => {
  const r = spliceCoverage(KINDS);
  assert.notEqual(r.code, KINDS);
  for (const s of r.spans) assert.match(r.code.slice(s.start, s.end), /^(;?__hbcCov\(\d+\);|\(__hbcCov\(\d+\), |\))$/);
  assert.ok(Buffer.from(removeSpans(r.code, r.spans), "utf8").equals(Buffer.from(KINDS, "utf8")));
  assert.equal(unsplice(r.code, r.spans), KINDS);
});

test("AT-13: every function kind gets exactly one id, ids 0..n-1 in source order", () => {
  const r = spliceCoverage(KINDS);
  assert.equal(r.map.length, r.sites.length);
  r.map.forEach((f, i) => {
    assert.equal(f.id, i);
    assert.equal(f.hbcFunctionId, null);
    assert.equal(KINDS.slice(f.start, f.end), KINDS.slice(r.sites[i]!.start, r.sites[i]!.end));
    if (i > 0) assert.ok(f.start > r.map[i - 1]!.start);
    assert.equal(r.code.split(`__hbcCov(${i})`).length, 2, `one counter for id ${i}`);
  });
  const by = (name: string) => r.sites.filter((s) => s.name === name);
  const one = (name: string) => { const s = by(name); assert.equal(s.length, 1, name); return s[0]!; };
  assert.equal(one("decl").kind, "function");
  assert.equal(one("named").kind, "function");
  assert.deepEqual([one("arrowExpr").kind, one("arrowExpr").expressionBody], ["arrow", true]);
  assert.equal(one("arrowObj").expressionBody, true);
  assert.equal(one("arrowBlock").expressionBody, false);
  assert.deepEqual([one("asyncArrow").async, one("asyncArrow").expressionBody], [true, true]);
  assert.equal(one("m").kind, "method");
  assert.equal(one("g").kind, "getter");
  assert.equal(one("s").kind, "setter");
  assert.deepEqual([one("gen").generator, one("ag").async, one("ag").generator], [true, true, true]);
  assert.equal(one("arrowProp").kind, "arrow");
  assert.equal(one("plain").kind, "function");
  assert.equal(by("constructor").length, 2);
  assert.ok(by("constructor").every((s) => s.kind === "constructor"));
  assert.deepEqual([one("cg").kind, one("cs").kind, one("cgen").generator, one("cam").async], ["getter", "setter", true, true]);
  assert.equal(one("#priv").kind, "method");
  assert.equal(one("field").kind, "arrow");
  assert.equal(one("expressionGenerator").generator, true);
  assert.equal(r.sites.filter((s) => s.name === null).length, 3, "computed key, the IIFE arrow, the catch arrow");
  assert.equal(r.map.length, 35);
});

test("splicing keeps behaviour (directives stay directives) and every called function sets its bit", async () => {
  const r = spliceCoverage(KINDS);
  const cov = new Set<number>();
  const before = await run(KINDS);
  assert.match(before, /^undefined undefined object 1,2 ta 3 5$/m);
  assert.equal(await run(r.code, cov), before);
  const neverCalled = r.map.filter((f) => KINDS.slice(f.start).startsWith("(e) =>")).map((f) => f.id);
  assert.equal(neverCalled.length, 1);
  assert.deepEqual([...cov].sort((a, b) => a - b), r.map.map((f) => f.id).filter((id) => !neverCalled.includes(id)));
});

test("metroModuleId comes from the enclosing __d factory", () => {
  const src = "var top = function () {};\n__d(function (g, r, i, a, m, e, d) { function inner() { return () => 1; } }, 42, [1]);\n__d(function () {}, 7);\n";
  const r = spliceCoverage(src);
  assert.deepEqual(r.map.map((f) => [f.name, f.metroModuleId]), [["top", null], [null, 42], ["inner", 42], [null, 42], [null, 7]]);
});

test("refuses a source that already mentions the counter name", () => {
  assert.throws(() => spliceCoverage("var __hbcCov = 1;"), /__hbcCov/);
  assert.equal(spliceCoverage("var x = 1;").code, "var x = 1;");
});

test("construct fixtures: spliced and original print the same in node:vm", async (t) => {
  const root = join(import.meta.dirname, "../../fixtures/constructs");
  let compared = 0, silent = 0, fns = 0;
  for (const dir of readdirSync(root).sort()) {
    const f = join(root, dir, "source.js");
    if (!existsSync(f)) continue;
    const src = readFileSync(f, "utf8");
    const r = spliceCoverage(src);
    assert.equal(removeSpans(r.code, r.spans), src, dir);
    const a = await run(src);
    if (a !== (await run(src))) continue; // nondeterministic in node; not a splice question
    assert.equal(await run(r.code), a, dir);
    compared++;
    fns += r.map.length;
    if (a === "" || a.startsWith("THROW")) silent++;
  }
  t.diagnostic(`compared ${compared}, functions ${fns}, empty-or-throwing ${silent}`);
  assert.ok(compared >= 250, `compared ${compared}`);
  assert.ok(silent < compared / 10, `too many silent fixtures: ${silent}`);
});

test("sweep-tier timing on a large local source (skipped unless HBC2JS_COV_TIMING_SRC is set)", { skip: !process.env["HBC2JS_COV_TIMING_SRC"] }, (t) => {
  const src = readFileSync(process.env["HBC2JS_COV_TIMING_SRC"]!, "utf8");
  const t0 = performance.now();
  const r = spliceCoverage(src);
  const ms = performance.now() - t0;
  assert.equal(unsplice(r.code, r.spans), src);
  t.diagnostic(`${src.length} chars, ${r.map.length} functions, ${ms.toFixed(0)} ms, heap ${(process.memoryUsage().heapUsed / 2 ** 20).toFixed(0)} MiB`);
});

// ---- mutation-testing additions (each pins a hole found by manual mutation of map.ts / splice.ts) ----
test("nested functions: ids follow start order (outer before inner), not end order", () => {
  const r = spliceCoverage("function outer() { function inner() { return () => 1; } return inner; }");
  assert.deepEqual(r.map.map((f) => f.name), ["outer", "inner", null]);
  assert.deepEqual(r.sites.map((s) => s.kind), ["function", "function", "arrow"]);
  assert.ok(r.map.every((f, i) => i === 0 || f.start > r.map[i - 1]!.start));
  assert.equal(r.code, "function outer() {__hbcCov(0); function inner() {__hbcCov(1); return () => (__hbcCov(2), 1); } return inner; }");
});

test("a semicolon is inserted only after a directive that lacks one", () => {
  assert.equal(spliceCoverage('function f() { "use strict"; return 1; }').code, 'function f() { "use strict";__hbcCov(0); return 1; }');
  assert.equal(spliceCoverage("function f() { 'use strict' }").code, "function f() { 'use strict';__hbcCov(0); }");
});

test("names come from assignments, member assignments and default parameters", () => {
  const r = spliceCoverage('var o = {}; var x; x = function () {}; o.y = function () {}; o.z = () => 1; o[k] = () => 2; function f(a = () => 3) {}');
  assert.deepEqual(r.map.map((f) => f.name), ["x", "y", "z", null, "f", "a"]);
});

test("object/class keys: string and numeric keys name the method, computed identifiers do not", () => {
  const r = spliceCoverage('var o = { "str-key"() {}, 5() {}, [k]() {}, plain() {} };');
  assert.deepEqual(r.map.map((f) => f.name), ["str-key", "5", null, "plain"]);
});

test("metroModuleId: nearest enclosing __d wins; member-call __d works; only the factory argument is inside", () => {
  const nested = spliceCoverage("__d(function () { __d(function () { return () => 0; }, 2); }, 1);");
  assert.deepEqual(nested.map.map((f) => f.metroModuleId), [1, 2, 2]);
  const member = spliceCoverage("global.__d(function () {}, 9);");
  assert.deepEqual(member.map.map((f) => f.metroModuleId), [9]);
  const callee = spliceCoverage("(function () {}).__d(function () {}, 5);");
  assert.deepEqual(callee.map.map((f) => f.metroModuleId), [null, 5]);
  const noId = spliceCoverage("__d(function () {}, 'x');");
  assert.deepEqual(noId.map.map((f) => f.metroModuleId), [null]);
});

test("bad counter names are refused; a custom good one is used", () => {
  for (const bad of ["1bad", "a b", "x;y", "", "a-b"]) assert.throws(() => spliceCoverage("var q;", bad), /bad counter/, JSON.stringify(bad));
  assert.equal(spliceCoverage("function f() {}", "$c").code, "function f() {$c(0);}");
});

test("top-level return (CommonJS-style wrapper bodies) is accepted", () => {
  const r = spliceCoverage("return function () {};");
  assert.equal(r.map.length, 1);
  assert.equal(unsplice(r.code, r.spans), "return function () {};");
});
