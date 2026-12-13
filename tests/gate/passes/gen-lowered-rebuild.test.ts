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
const fixture = (file: string): string => {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs");
  const d = readdirSync(dir).find((n) => n.startsWith("900"))!;
  return readFileSync(join(dir, d, file), "utf8");
};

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

test("gen-lowered rebuild: 903 counterLoop — the loop's back edge 1 -> 1 is refused in this step (R-GL8 loop-shape)", () => {
  const r = rebuildStraightLine(graph(input("903-counterLoop")));
  assert.ok(isRefusal(r) && r.refused === "loop-shape", JSON.stringify(r).slice(0, 200));
});

test("gen-lowered rebuild: 901 g / override — a handler slot (source try around a yield) is not straight-line", () => {
  for (const name of ["901-g", "901-override"]) {
    const r = rebuildStraightLine(graph(input(name)));
    assert.ok(isRefusal(r) && r.refused === "not-straight-line", `${name}: ${JSON.stringify(r).slice(0, 200)}`);
  }
});
