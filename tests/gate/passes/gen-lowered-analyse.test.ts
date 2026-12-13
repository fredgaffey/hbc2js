// gen-lowered (docs/specs/passes/37-gen-lowered.md section 3 steps 1-2): unit
// tests for the pure analysis over a lowered v>=97 generator — role slots by
// role (status, resume index, handler, thrown) and the arm graph. Inputs are
// v99 decompiles of fixtures 900-903 (identical at v98 apart from the header),
// saved under gen-lowered-inputs/ and parsed back with js-to-stmts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { jsToStmts } from "../../support/js-to-stmts.ts";
import { analyseLowered, isRefusal, type ArmGraph, type Exit } from "../../../src/passes/gen-lowered/analyse.ts";
import { printProgram } from "../../../src/passes/ast.ts";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";

const input = (name: string): Stmt => {
  const [s] = jsToStmts(readFileSync(join(repoRoot(), "tests", "gate", "passes", "gen-lowered-inputs", `${name}.v99.txt`), "utf8"));
  return s!;
};
const show = (e: Expr): string => printProgram([{ k: "expr", expr: e }]).trim().replace(/;$/, "");
const ok = (name: string): ArmGraph => {
  const r = analyseLowered(input(name));
  if (isRefusal(r)) assert.fail(`${name}: refused ${r.refused}: ${r.detail}`);
  return r;
};
const exitsOf = (g: ArmGraph, k: number, branch: "next" | "throw" | "return"): Exit[] => g.arms.get(k)!.paths[branch].map((p) => p.exit);

test("gen-lowered analyse: 900 steps — role slots found by role, no handler slots (no try around a yield)", () => {
  const g = ok("900-steps");
  assert.deepEqual(g.slots, { status: "_e1_3", index: "_e1_2", handler: null, thrown: null, actionParam: "a1" });
});

test("gen-lowered analyse: 900 steps — three straight-line arms, suspensions 0->1->2, completion in 2", () => {
  const g = ok("900-steps");
  assert.deepEqual([...g.arms.keys()].sort(), [0, 1, 2]);
  const s0 = exitsOf(g, 0, "next");
  assert.equal(s0.length, 1);
  assert.equal(s0[0]!.k, "suspend");
  assert.equal(s0[0]!.k === "suspend" && s0[0]!.to, 1);
  assert.equal(s0[0]!.k === "suspend" && show(s0[0]!.source), "_e1_0");
  const s1 = exitsOf(g, 1, "next");
  assert.equal(s1[0]!.k === "suspend" && s1[0]!.to, 2);
  assert.equal(s1[0]!.k === "suspend" && show(s1[0]!.source), "_e5_0 + r5");
  assert.deepEqual(exitsOf(g, 2, "next").map((e) => e.k), ["complete"]);
  for (const k of [0, 1, 2]) {
    assert.deepEqual(exitsOf(g, k, "throw").map((e) => e.k), ["throw"], `state ${k} throw branch`);
    assert.deepEqual(exitsOf(g, k, "return").map((e) => e.k), ["complete"], `state ${k} return branch`);
    assert.equal(g.arms.get(k)!.prologue, true);
  }
  // the fall-through segment of arm 2 holds the source print, the sent value is read
  const seg = printProgram(g.arms.get(2)!.paths.next[0]!.trace);
  assert.match(seg, /"steps body"/);
  assert.match(seg, /_e5_1 = r0/);
});

test("gen-lowered analyse: 901 g — handler and thrown slots from the catch-all landing, redispatch edges by handler value", () => {
  const g = ok("901-g");
  assert.deepEqual(g.slots, { status: "_e1_10", index: "_e1_9", handler: "_e1_7", thrown: "_e1_8", actionParam: "a1" });
  const redispatch = new Set<number>();
  for (const arm of g.arms.values()) for (const b of ["next", "throw", "return"] as const) for (const p of arm.paths[b]) if (p.exit.k === "redispatch") redispatch.add(p.exit.to);
  assert.deepEqual([...redispatch].sort((a, b) => a - b), [1, 4, 7]);
});

test("gen-lowered analyse: 902 inner and 903 counterLoop are analysable lowered generators", () => {
  for (const name of ["902-inner", "903-counterLoop", "901-override"]) {
    const g = ok(name);
    assert.ok(g.arms.has(0), `${name}: no start arm`);
    assert.ok([...g.arms.values()].some((a) => a.paths.next.some((p) => p.exit.k === "suspend")), `${name}: no suspension`);
  }
});

test("gen-lowered analyse: 903 makeIter look-alike is refused (R-GL1 no-provenance; its body R-GL2 protocol-shape)", () => {
  const s = input("903-makeIter");
  const r = analyseLowered(s);
  assert.ok(isRefusal(r) && r.refused === "no-provenance");
  assert.ok(s.k === "func");
  const body = s.body.find((b) => b.k === "func")!;
  const rb = analyseLowered(body, { skipProvenance: true });
  assert.ok(isRefusal(rb) && rb.refused === "protocol-shape", JSON.stringify(rb).slice(0, 200));
});

test("gen-lowered analyse: 901 g — handler value flows along suspension edges; a throw at each yield re-dispatches to the innermost source handler", () => {
  const g = ok("901-g");
  const at = (k: number): number | null => g.arms.get(k)!.entryHandler;
  assert.equal(at(0), 0, "start: no source handler active");
  assert.equal(at(3), 1, "after yield 1: inside the outer try (handler 1 = outer finally)");
  assert.equal(at(9), 3, "after yield 2: inside the inner try (handler 3 = inner catch)");
  const throwAt = (k: number): Exit[] => exitsOf(g, k, "throw");
  assert.deepEqual(throwAt(9), [{ k: "redispatch", to: 7, handler: 3 }], "throw at yield 2 -> inner catch (state 7)");
  assert.deepEqual(throwAt(8), [{ k: "redispatch", to: 4, handler: 2 }], "throw at yield 3 (in the catch) -> inner finally (state 4)");
  assert.deepEqual(throwAt(3), [{ k: "redispatch", to: 1, handler: 1 }], "throw at yield 1 -> outer finally (state 1)");
  assert.deepEqual(throwAt(0).map((e) => e.k), ["throw"], "throw before start: no handler");
  // handler states ignore the action (no S5 prologue)
  for (const k of [1, 4, 7]) assert.equal(g.arms.get(k)!.prologue, false, `state ${k}`);
  const yielded = new Set<string>();
  for (const arm of g.arms.values()) for (const p of arm.paths.next) if (p.exit.k === "suspend") yielded.add(show(p.exit.source));
  assert.deepEqual([...yielded].sort(), ["1", "2", "3", "4", "5"]);
});

test("gen-lowered analyse: 903 counterLoop — the loop's yield is a back edge 1 -> 1, a source if forks the arm", () => {
  const g = ok("903-counterLoop");
  assert.deepEqual([...g.arms.keys()].sort(), [0, 1]);
  const s1 = exitsOf(g, 1, "next");
  assert.ok(s1.some((e) => e.k === "suspend" && e.to === 1));
  assert.ok(s1.some((e) => e.k === "complete"));
  assert.ok(g.arms.get(1)!.paths.next.every((p) => p.conds.length > 0), "the loop test is a recorded condition, not folded");
});
