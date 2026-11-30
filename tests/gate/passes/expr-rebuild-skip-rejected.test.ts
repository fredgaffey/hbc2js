// ladder-1130 (refusal census, tools/passes/refusal-census.ts): one
// expr-rebuild candidate that `classifySite` accepts but the checker rejects
// used to poison its WHOLE statement list -- the stage-B driver refuses the
// list, so every later fold in it was lost (rn-template: ~1,400 lists
// abandoned; react-navigation: ~3,500). The matcher now pre-runs the
// checker's own expression-only obligation on each candidate and skips the
// ones it would reject, so the rest of the list still folds
// (docs/specs/passes/02-expr-rebuild.md section 10).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { applyAstPasses, expressionOnlyCheck } from "../../../src/passes/ast.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { printProgram } from "../../../src/emit/print.ts";

const assign = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const call = (callee: Expr, args: readonly Expr[]): Expr => ({ k: "call", callee, args });
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });

const baseCtx: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> = {
  analysis: null as unknown as PassContext["analysis"],
  functionIndex: 0,
  cfg: { generator: { info: { era: "none", kind: "normal" } } } as unknown as PassContext["cfg"],
  hbcVersion: 94,
  layoutClass: "hbc94" as PassContext["layoutClass"],
  diagnostic: () => {},
};

test("expr-rebuild: a checker-rejected candidate does not block later folds in the same list (rn-template fn#17)", () => {
  // Folding `r13 = r10.call(r2)` into the `Reflect.apply` argument list is
  // the candidate the effect-sequence obligation rejects; `r9`'s fold is
  // independent of it and must still happen.
  const reflectApply = (f: Expr, t: Expr, args: readonly Expr[]): Expr => call(member(id("Reflect"), "apply"), [f, t, { k: "array", elements: args } as Expr]);
  const body: readonly Stmt[] = [
    assign("r13", call(member(id("r10"), "call"), [id("r2")])),
    assign("r2", reflectApply(id("r5"), id("r7"), [id("r3"), id("r13")])),
    assign("r9", call(id("g"), [])),
    exprStmt(call(id("use"), [id("r9"), id("r2")])),
  ];
  const r = applyAstPasses(body, [exprRebuild], baseCtx);
  const out = printProgram(r.body);
  assert.match(out, /use\(g\(\), r2\)/, `the independent r9 fold must still happen:\n${out}`);
});

test("expressionOnlyCheck: deleting a dead first def of a live-in register is not a new read-before-def (rn-template fn#26)", () => {
  // `r0` is live in (read by the first statement), then written twice; the
  // first write is dead. Deleting it changes which statement is r0's first
  // def, but the live-in reads are exactly the same unchanged-prefix reads
  // before and after, so the checker must accept it.
  const body: readonly Stmt[] = [
    assign("r3", member(id("r0"), "formatValueCalls")),
    assign("r0", id("globalThis")),
    assign("r0", id("h")),
    exprStmt(call(id("use"), [id("r3"), id("r0")])),
  ];
  const r = applyAstPasses(body, [exprRebuild], baseCtx);
  assert.deepEqual(r.abandoned.map((a) => a.reason), [], "no site may be abandoned");
  assert.equal(printProgram(r.body), "r3 = r0.formatValueCalls;\nr0 = h;\nuse(r3, r0);\n", "the dead `r0 = globalThis` is deleted");
});

test("expressionOnlyCheck: a read moved ahead of the first def is still refused, even with live-in reads in the prefix", () => {
  // before: r0 live in (prefix read), then `r0 = x; r1 = r0` -- r1 reads x.
  // after swaps them, so r1 now reads the live-in value: a NEW live-in read
  // outside the unchanged prefix, which the relaxation must not carry.
  const head = assign("r3", member(id("r0"), "p"));
  const tail = exprStmt(call(id("use"), [id("r1"), id("r3")]));
  const before: readonly Stmt[] = [head, assign("r0", id("x")), assign("r1", id("r0")), tail];
  const after: readonly Stmt[] = [head, assign("r1", id("r0")), assign("r0", id("x")), tail];
  const v = expressionOnlyCheck(before, after);
  assert.equal(v.ok, false);
});
