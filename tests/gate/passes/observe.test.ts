// Explicit-ladder slice H1 (design/explicit-ladder §2): the `observe` hook
// both pass drivers call immediately before each rung (and once with
// "<end>"), and the extracted stage-A/stage-B context builders the single-rung
// harness (H2) rebuilds a rung's context with. Production never sets
// `observe`, so these tests pin that it sees every rung in order with the
// exact tree that rung receives, and that setting it changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import type { Stmt as AstStmt } from "../../../src/emit/ast.ts";
import { printTree, structure } from "../../../src/structure/index.ts";
import type { Stmt, StructuredFunction } from "../../../src/structure/ir.ts";
import { applyAstPasses } from "../../../src/passes/ast.ts";
import { applyPasses } from "../../../src/passes/driver.ts";
import { stageAContext, stageBContext } from "../../../src/passes/index.ts";
import type { ModuleView } from "../../../src/passes/tree.ts";
import { forHeader } from "../../../src/passes/for-header/index.ts";
import { loopCond } from "../../../src/passes/loop-cond/index.ts";
import type { RungObservation, Pass, PassContext } from "../../../src/passes/types.ts";
import { countingLoop, deepFreeze } from "./synth.ts";

type BaseA = Omit<PassContext, "applied" | "structured" | "parentOf">;
const baseA = (cfg: ReturnType<typeof countingLoop>): BaseA => ({ analysis: null as unknown as PassContext["analysis"], functionIndex: 0, cfg, hbcVersion: 94, layoutClass: "hbc94" as PassContext["layoutClass"], diagnostic: () => {} });

test("H1 stage A: observe sees every rung in order, with the tree that rung receives, then <end>", () => {
  const cfg = countingLoop();
  const fn = deepFreeze(structure(cfg));
  const seen: RungObservation[] = [];
  const r = applyPasses(fn, [loopCond as Pass<Stmt>, forHeader as Pass<Stmt>], baseA(cfg), (p) => seen.push(p));
  assert.deepEqual(seen.map((p) => p.before), ["loop-cond", "for-header", "<end>"]);
  assert.ok(seen.every((p) => p.stage === "A" && p.functionIndex === 0));
  assert.equal(seen[0]!.tree, fn, "first rung receives the input function itself");
  assert.notEqual(seen[1]!.tree, fn, "for-header receives loop-cond's output");
  assert.equal(seen[2]!.tree, r.fn, "<end> is the result");
  assert.deepEqual(seen.map((p) => p.applied), [[], ["loop-cond"], ["loop-cond", "for-header"]]);
  // for-header run alone on loop-cond's output reproduces the final tree:
  // the recorded input is exactly what the rung received.
  const alone = applyPasses(seen[1]!.tree as StructuredFunction, [forHeader as Pass<Stmt>], baseA(cfg));
  assert.equal(printTree(alone.fn), printTree(r.fn));
  // Observing changes nothing.
  const plain = applyPasses(fn, [loopCond as Pass<Stmt>, forHeader as Pass<Stmt>], baseA(cfg));
  assert.equal(printTree(plain.fn), printTree(r.fn));
  assert.deepEqual(plain.applied, r.applied);
});

// Two toy stage-B rungs: `p1` turns comment "a" into "b", `p2` turns "b" into "c".
const toy = (name: string, from: string, to: string): Pass<readonly AstStmt[]> => ({
  name,
  stage: "B",
  targets: [],
  catalogue: [],
  match: (list) => (list.some((s) => s.k === "comment" && s.text === from) ? { root: list, nodes: [], at: { functionIndex: 3, offset: 0 }, data: null } : null),
  rewrite: (m) => m.root.map((s) => (s.k === "comment" && s.text === from ? { ...s, text: to } : s)),
  check: () => ({ ok: true }),
});
type BaseB = Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody">;
const baseB: BaseB = { analysis: null as unknown as PassContext["analysis"], functionIndex: 3, cfg: null as unknown as PassContext["cfg"], hbcVersion: 96, layoutClass: "hbc96" as PassContext["layoutClass"], diagnostic: () => {} };
const texts = (t: RungObservation["tree"]): string[] => (t as readonly AstStmt[]).map((s) => (s.k === "comment" ? s.text : s.k));

test("H1 stage B: observe sees every rung in order (after the interpose), then <end>", () => {
  const body: readonly AstStmt[] = deepFreeze([{ k: "comment", text: "a" }]);
  const seen: RungObservation[] = [];
  const interpose = { before: "p2", apply: (b: readonly AstStmt[]) => [...b, { k: "comment", text: "x" } as AstStmt] };
  const passes = [toy("p1", "a", "b"), toy("p2", "b", "c"), toy("p3", "zzz", "q")];
  const r = applyAstPasses(body, passes, baseB, interpose, (p) => seen.push(p));
  assert.deepEqual(seen.map((p) => p.before), ["p1", "p2", "p3", "<end>"]);
  assert.ok(seen.every((p) => p.stage === "B" && p.functionIndex === 3));
  assert.equal(seen[0]!.tree, body);
  assert.deepEqual(texts(seen[1]!.tree), ["b", "x"], "p2 receives p1's output with the interpose already applied");
  assert.deepEqual(texts(seen[2]!.tree), ["c", "x"]);
  assert.equal(seen[3]!.tree, r.body);
  assert.deepEqual(seen.map((p) => p.applied), [[], ["p1"], ["p1", "p2"], ["p1", "p2"]]);
  assert.ok(seen.every((p) => typeof p.workSpent === "number"));
  assert.ok(seen[0]!.workSpent! <= seen[1]!.workSpent! && seen[1]!.workSpent! <= seen[2]!.workSpent!);
  const plain = applyAstPasses(body, passes, baseB, interpose);
  assert.deepEqual(plain, r);
});

test("H1 stage B: an interpose with no matching rung runs before <end>", () => {
  const seen: RungObservation[] = [];
  const r = applyAstPasses([{ k: "comment", text: "a" }], [toy("p1", "a", "b")], baseB, { before: "nope", apply: (b) => [...b, { k: "comment", text: "x" } as AstStmt] }, (p) => seen.push(p));
  assert.deepEqual(seen.map((p) => p.before), ["p1", "<end>"]);
  assert.equal(seen[1]!.tree, r.body);
  assert.deepEqual(texts(r.body), ["b", "x"]);
});

test("H1: stageAContext/stageBContext build the context the hooks use", () => {
  const analysis = {
    module: {
      header: { version: 96 },
      layout: { layoutClass: "hbc96" },
      functions: [{ name: "C", header: { flags: { prohibitInvoke: "call" } } }, { name: "g", header: { flags: { prohibitInvoke: "construct" } } }, { name: "h", header: { flags: { prohibitInvoke: "none" } } }],
    },
  } as unknown as PassContext["analysis"];
  const view = {} as ModuleView;
  const cfg = { functionIndex: 2 } as unknown as PassContext["cfg"];
  const sink = (): void => {};
  const a = stageAContext(analysis, view, cfg, sink);
  assert.deepEqual(Object.keys(a), ["analysis", "functionIndex", "cfg", "hbcVersion", "layoutClass", "module", "diagnostic"]);
  assert.equal(a.functionIndex, 2);
  assert.equal(a.hbcVersion, 96);
  assert.equal(a.module, view);
  const fn = { k: "func", params: [{ name: "a" }, { name: "b", init: { k: "lit", value: 1 } }], body: [] } as unknown as Parameters<typeof stageBContext>[2];
  const b = stageBContext(analysis, view, fn, cfg, sink);
  assert.deepEqual(Object.keys(b), ["analysis", "functionIndex", "cfg", "hbcVersion", "layoutClass", "module", "fnParams", "functionMeta", "diagnostic"]);
  assert.deepEqual(b.fnParams, { names: ["a", "b"], simple: false });
  assert.deepEqual([0, 1, 2, 9].map((i) => b.functionMeta!(i)), [{ name: "C", role: "ctor" }, { name: "g", role: "nc" }, { name: "h", role: "plain" }, null]);
});

test("H1: decompile with passes.observe sees both stages and produces identical output", () => {
  const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests/fixtures/constructs/04-for-loop-basic/v96.hbc")));
  const seen: RungObservation[] = [];
  const observed = decompile(bytes, { moduleName: "x", passes: { observe: (p) => seen.push(p) } }).code;
  assert.equal(observed, decompile(bytes, { moduleName: "x" }).code);
  for (const stage of ["A", "B"] as const) {
    const pts = seen.filter((p) => p.stage === stage);
    assert.ok(pts.length > 0, `stage ${stage} observed`);
    assert.ok(pts.some((p) => p.before === "<end>"), `stage ${stage} reaches <end>`);
  }
});
