// pcclean-1130 (fixture 610 `plain`, T2 DIVERGENT `abc !7` vs `abc a!7`):
// inside a try block, `r0 = r2; f(); r0 = r2 + r1;` -- expr-rebuild's local
// dead-store proof (D-a) saw the redefinition and deleted `r0 = r2`, but
// `f()` can throw into a handler that reads `r0`, so the store is live on
// the exception edge. Exposed once the matcher skipped (rather than
// abandoned) checker-rejected candidates. Both the matcher and the checker
// must refuse removing a write the enclosing handler/finalizer reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { applyAstPasses } from "../../../src/passes/ast.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import { check } from "../../../src/passes/expr-rebuild/check.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { printProgram } from "../../../src/emit/print.ts";

const assign = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const bin = (op: string, left: Expr, right: Expr): Expr => ({ k: "bin", op, left, right }) as Expr;
const callStmt = (callee: string): Stmt => ({ k: "expr", expr: { k: "call", callee: id(callee), args: [] } });
const ret = (e: Expr): Stmt => ({ k: "return", arg: e });

const baseCtx: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> = {
  analysis: null as unknown as PassContext["analysis"],
  functionIndex: 0,
  cfg: { generator: { info: { era: "none", kind: "normal" } } } as unknown as PassContext["cfg"],
  hbcVersion: 94,
  layoutClass: "hbc94" as PassContext["layoutClass"],
  diagnostic: () => {},
};

const block = (): Stmt[] => [assign("r2", bin("+", id("r0"), lit("\"a\""))), assign("r0", id("r2")), callStmt("a1"), assign("r1", lit("\"b\"")), assign("r0", bin("+", id("r2"), id("r1")))];

for (const where of ["catch", "finally"] as const) {
  const mk = (b: readonly Stmt[]): Stmt[] => {
    const reader = [assign("r2", id("r0")), ret(id("r2"))];
    const t: Stmt = where === "catch" ? { k: "try", block: b, param: "e", handler: reader } : { k: "try", block: b, param: null, handler: [], hasCatch: false, finalizer: [{ k: "expr", expr: { k: "call", callee: id("use"), args: [id("r0")] } }] };
    return [assign("r0", lit("\"\"")), t, ret(id("r0"))];
  };

  test(`expr-rebuild: a store the ${where} reads survives a later redefinition in the try block`, () => {
    const r = applyAstPasses(mk(block()), [exprRebuild], baseCtx);
    const out = printProgram(r.body);
    assert.match(out, /r0 = (r2|r0 \+ "a");\s*a1\(\)/, `the write of r0 before a1() must stay:\n${out}`);
  });

  test(`expr-rebuild check: rejects deleting a write the ${where} reads`, () => {
    const b = block();
    const fnBody = mk(b);
    const after = [b[0]!, ...b.slice(2)];
    const ctx = { ...baseCtx, applied: [], fnBody } as PassContext;
    const res = check(b, after, ctx);
    assert.equal(res.ok, false, "the checker accepted removing an exception-live store");
  });
}
