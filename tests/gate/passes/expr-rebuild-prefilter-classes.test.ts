// exprpre-1130: the two largest classes of expr-rebuild candidates the
// `effect-check-prefilter` skipped (docs/specs/passes/02-expr-rebuild.md
// section 12), each a fold that is actually sound:
//   1. the emitter's own `Reflect.apply`/`Reflect.construct` callee read
//      reordered against a folded argument (that read is not in the
//      original program at all), and
//   2. a live-in register whose dead-ish first def is itself the folded
//      store (`r1 = _e13_0; r1 = r1[r4]` with `r1` read earlier).
// Both must fold now; the real reorderings next to them must still not.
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
const index = (obj: Expr, prop: Expr): Expr => ({ k: "member", obj, prop, computed: true });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const arr = (elements: readonly Expr[]): Expr => ({ k: "array", elements }) as Expr;
const reflectApply = (f: Expr, t: Expr, args: readonly Expr[], reflect: Expr = id("Reflect")): Expr => call(member(reflect, "apply"), [f, t, arr(args)]);

const baseCtx: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> = {
  analysis: null as unknown as PassContext["analysis"],
  functionIndex: 0,
  cfg: { generator: { info: { era: "none", kind: "normal" } } } as unknown as PassContext["cfg"],
  hbcVersion: 94,
  layoutClass: "hbc94" as PassContext["layoutClass"],
  diagnostic: () => {},
};
const run = (body: readonly Stmt[]): string => printProgram(applyAstPasses(body, [exprRebuild], baseCtx).body);

test("expr-rebuild: a Reflect.apply result folds into the next Reflect.apply's argument list (rn-template class 1)", () => {
  const out = run([
    assign("r19", reflectApply(member(id("r12"), "String"), id("r11"), [id("r14")])),
    assign("r15", reflectApply(id("r17"), id("undefined"), [id("r6"), id("r19")])),
    exprStmt(call(id("use"), [id("r15")])),
  ]);
  assert.doesNotMatch(out, /r19 =/, `r19 must fold into the outer argument list:\n${out}`);
  assert.match(out, /Reflect\.apply\(r17, undefined, \[r6, Reflect\.apply\(r12\.String, r11, \[r14\]\)\]\)/, out);
});

test("expr-rebuild: a Reflect.construct result folds into a Reflect.apply argument list", () => {
  const construct = call(member(id("Reflect"), "construct"), [id("r2"), arr([id("r3")]), id("r2")]);
  const out = run([assign("r5", construct), exprStmt(reflectApply(id("r7"), id("r8"), [id("r5")]))]);
  assert.doesNotMatch(out, /r5 =/, out);
});

test("expr-rebuild: a REAL member read in the outer call still blocks moving a call past it", () => {
  // `r18.p` is a property read the program performs; folding `f()` into the
  // argument list would run that read before `f()`.
  const out = run([assign("r19", call(id("f"), [])), exprStmt(reflectApply(id("r17"), member(id("r18"), "p"), [id("r19")]))]);
  assert.match(out, /r19 = f\(\);/, out);
});

test("expr-rebuild: a program-level (global-marked) Reflect is a real read and gets no exemption", () => {
  const userReflect: Expr = { k: "ident", name: "Reflect", global: true };
  const out = run([assign("r19", call(id("f"), [])), exprStmt(reflectApply(id("r17"), id("r1"), [id("r19")], userReflect))]);
  assert.match(out, /r19 = f\(\);/, out);
});

test("expr-rebuild: a live-in register's folded first def is not a new read-before-def (rn-template class 2)", () => {
  // `r1` is live in (read by `use0(r1)`), then `r1 = _e13_0; r1 = r1[r4]`.
  // Folding rewrites r1's first def in place: the only read ahead of it is
  // the unchanged prefix read, which sees the live-in value either way.
  const body: readonly Stmt[] = [
    exprStmt(call(id("use0"), [id("r1")])),
    assign("r1", id("_e13_0")),
    assign("r1", index(id("r1"), id("r4"))),
    exprStmt(call(id("use"), [id("r1")])),
  ];
  const out = run(body);
  assert.match(out, /r1 = _e13_0\[r4\];/, out);
  assert.doesNotMatch(out, /r1 = _e13_0;/, out);
});

test("expressionOnlyCheck: a rewritten first def that moves a mid-region read ahead of it is still refused", () => {
  const before: readonly Stmt[] = [exprStmt(call(id("use0"), [id("r1")])), assign("r1", lit("1")), exprStmt(call(id("use"), [id("r1")]))];
  // `use(r1)` hoisted above the (rewritten) first def: it would now read the live-in value.
  const after: readonly Stmt[] = [before[0]!, exprStmt(call(id("use"), [id("r1")])), assign("r1", lit("2"))];
  assert.equal(expressionOnlyCheck(before, after, { carryRewrittenFirstDef: true }).ok, false);
});
