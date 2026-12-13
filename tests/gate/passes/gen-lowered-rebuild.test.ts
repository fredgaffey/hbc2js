// gen-lowered (docs/specs/passes/37-gen-lowered.md section 3.2, step 4 for
// straight-line generators): rebuildStraightLine turns the arm graph of a
// lowered v>=97 generator with no source try and no loop back into a
// function* body. The rebuilt 900 `steps` is printed, wrapped as a
// function*, and driven under node:vm through the fixture's own
// next/throw/return interleavings against its expected.txt (pure Node, no
// Hermes). Inputs: the v99 excerpts in gen-lowered-inputs/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { repoRoot } from "../../support/paths.ts";
import { jsToStmts } from "../../support/js-to-stmts.ts";
import { analyseLowered, isRefusal, type ArmGraph } from "../../../src/passes/gen-lowered/analyse.ts";
import { rebuildStraightLine } from "../../../src/passes/gen-lowered/rebuild.ts";
import { printProgram } from "../../../src/passes/ast.ts";
import type { Stmt } from "../../../src/passes/ast.ts";

const input = (name: string): Stmt => {
  const [s] = jsToStmts(readFileSync(join(repoRoot(), "tests", "gate", "passes", "gen-lowered-inputs", `${name}.v99.txt`), "utf8"));
  return s!;
};
const graph = (s: Stmt): ArmGraph => {
  const g = analyseLowered(s);
  if (isRefusal(g)) assert.fail(`analyse refused ${g.refused}: ${g.detail}`);
  return g;
};
const fixtureOf = (num: string, file: string): string => {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs");
  const d = readdirSync(dir).find((n) => n.startsWith(`${num}-`))!;
  return readFileSync(join(dir, d, file), "utf8");
};
const fixture = (file: string): string => fixtureOf("900", file);

/** The rebuilt function*: the stub's parameters, its non-role slots as
 *  locals, then the rebuilt body. */
function rebuiltSource(stub: Stmt, g: ArmGraph, body: readonly Stmt[]): string {
  assert.ok(stub.k === "func");
  const roles = new Set([g.slots.status, g.slots.index, g.slots.handler, g.slots.thrown]);
  const locals = stub.body.flatMap((s) => (s.k === "decl" ? s.names.filter((n) => !roles.has(n)) : []));
  return `function* ${stub.name}(${stub.params.map((p) => p.name).join(", ")}) {\n${locals.length ? `let ${locals.join(", ")};\n` : ""}${printProgram(body)}}\n`;
}

test("gen-lowered rebuild: 900 steps — protocol gone, sent values bound by yield, a return", () => {
  const stub = input("900-steps");
  const r = rebuildStraightLine(graph(stub));
  if (isRefusal(r)) assert.fail(`refused ${r.refused}: ${r.detail}`);
  const text = printProgram(r);
  for (const bad of ["__pc", "__exc", "_e1_2", "_e1_3", "done:", "arguments", "a1", "__hbc_"]) assert.ok(!text.includes(bad), `protocol text ${bad} left:\n${text}`);
  assert.match(text, /_e5_0 = yield _e1_0;/);
  assert.match(text, /_e5_1 = yield _e5_0 \+ 1;/);
  assert.match(text, /print\("steps body", _e5_0, _e5_1\);/);
  assert.match(text, /return _e5_0 \+ _e5_1;/);
});

test("gen-lowered rebuild: 900 steps — the rebuilt function* reproduces the fixture's next/throw/return interleavings under node:vm", () => {
  const stub = input("900-steps");
  const g = graph(stub);
  const r = rebuildStraightLine(g);
  if (isRefusal(r)) assert.fail(`refused ${r.refused}: ${r.detail}`);
  const src = fixture("source.js");
  const driver = src.slice(src.indexOf("function show("), src.indexOf("\nlet self;"));
  assert.ok(driver.includes("drive('after-done'"), "driver excerpt");
  const out: string[] = [];
  const ctx = vm.createContext({ print: (...a: unknown[]) => out.push(a.map(String).join(" ")) });
  vm.runInContext(rebuiltSource(stub, g, r) + driver, ctx);
  const expected = fixture("expected.txt").split("\n").slice(0, 8);
  assert.deepEqual(out, expected);
});

test("gen-lowered rebuild: 903 counterLoop — the back edge 1 -> 1 (refused by the straight-line step, R-GL8) is rebuilt as a loop and reproduces 903's last line under node:vm", () => {
  const stub = input("903-counterLoop");
  const g = graph(stub);
  const r = rebuildStraightLine(g);
  if (isRefusal(r)) assert.fail(`refused ${r.refused}: ${r.detail}`);
  assert.match(printProgram(r), /for \(;;\)|while \(true\)/);
  const src = fixtureOf("903", "source.js");
  const driver = src.slice(src.indexOf("const cl = counterLoop(3);"));
  const out: string[] = [];
  vm.runInContext(rebuiltSource(stub, g, r) + driver, vm.createContext({ print: (...a: unknown[]) => out.push(a.map(String).join(" ")) }));
  assert.deepEqual(out, fixtureOf("903", "expected.txt").trimEnd().split("\n").slice(-1));
});

test("gen-lowered rebuild: 901 g / override — a handler slot (source try around a yield) is not straight-line", () => {
  for (const name of ["901-g", "901-override"]) {
    const r = rebuildStraightLine(graph(input(name)));
    assert.ok(isRefusal(r) && r.refused === "not-straight-line", `${name}: ${JSON.stringify(r).slice(0, 200)}`);
  }
});

const PROTOCOL = ["__pc", "__exc", "done:", "arguments", "__hbc_"];

/** Rebuild every generator of fixture `num` (inputs `<num>-<name>.v99.txt`),
 *  run them with the fixture's own driver (the text after its `// ---- driver
 *  ----` marker) under node:vm, and compare with the whole expected.txt. */
function vmFixture(num: string, names: readonly string[]): Map<string, string> {
  const texts = new Map<string, string>();
  let prog = "";
  for (const name of names) {
    const stub = input(`${num}-${name}`);
    const g = graph(stub);
    const r = rebuildStraightLine(g);
    if (isRefusal(r)) assert.fail(`${num} ${name}: refused ${r.refused}: ${r.detail}`);
    const text = printProgram(r);
    for (const bad of PROTOCOL) assert.ok(!text.includes(bad), `${num} ${name}: protocol text ${bad} left:\n${text}`);
    texts.set(name, text);
    prog += rebuiltSource(stub, g, r);
  }
  const src = fixtureOf(num, "source.js");
  const at = src.indexOf("// ---- driver ----");
  assert.ok(at > 0, "driver marker");
  const out: string[] = [];
  vm.runInContext(prog + src.slice(at), vm.createContext({ print: (...a: unknown[]) => out.push(a.map(String).join(" ")) }));
  assert.deepEqual(out, fixtureOf(num, "expected.txt").trimEnd().split("\n"), prog);
  return texts;
}

test("gen-lowered rebuild: 904 if-split — a source if splitting the arms (rejoin at one state, an early return, a fork inside one arm) reproduces expected.txt under node:vm", () => {
  const t = vmFixture("904", ["branchy", "forkEnd", "inArm"]);
  assert.match(t.get("branchy")!, /if \(/);
  assert.equal((t.get("branchy")!.match(/yield/g) ?? []).length, 4, t.get("branchy"));
});

test("gen-lowered rebuild: 905 throw — a user throw on the .next() path is the source throw and reproduces expected.txt under node:vm", () => {
  const t = vmFixture("905", ["guard", "thrower"]);
  // `Error` is a global read before an impure concatenation: kept in a
  // register (section 3.2 (a) materialisation), so the operands are registers.
  assert.match(t.get("guard")!, /throw new \w+\(/);
  assert.match(t.get("guard")!, /throw "done-" \+ /);
  assert.match(t.get("thrower")!, /throw new TypeError\(/);
});

test("gen-lowered rebuild: 906 loop — back edges (counted, infinite left by return, nested, loop then yield) rebuild as loops and reproduce expected.txt under node:vm", () => {
  const t = vmFixture("906", ["counterLoop", "whileTrue", "nested", "afterLoop"]);
  for (const [name, text] of t) assert.match(text, /for \(;;\)|while \(true\)/, name);
  // nested: the outer source loop has no yield at its head, so its cycle
  // {i:j, row} is entered at both yields (a zero-trip inner loop goes
  // straight to `row`): the row loop is emitted twice (section 3.3 (c)).
  assert.ok((t.get("nested")!.match(/for \(;;\)|while \(true\)/g) ?? []).length >= 2, t.get("nested"));
});
