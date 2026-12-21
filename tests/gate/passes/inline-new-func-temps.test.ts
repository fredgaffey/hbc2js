// integrate-1218 (fixture 110 after fix1804's closure join): inline-new's
// template folds `let t = <function expression>; S(...t...)` into the next
// statement, as hermesc's inlined copy in the calling frame already is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTemplate, foldFuncTemps } from "../../../src/passes/inline-new/match.ts";
import { printProgram } from "../../../src/emit/print.ts";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";

const fn: Expr = { k: "func", name: null, params: [], body: [{ k: "return", arg: { k: "lit", text: "1" } }] } as Expr;
const wrapped: Expr = { k: "seq", exprs: [{ k: "lit", text: "0" }, fn] } as Expr;
const id = (name: string): Expr => ({ k: "ident", name }) as Expr;
const init = (name: string, value: Expr): Stmt => ({ k: "init", kind: "let", name, value }) as Stmt;
const call = (...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id("set"), args } }) as Stmt;
const p = (b: readonly Stmt[]): string => printProgram(b);

test("foldFuncTemps: a once-read closure temp folds into the next statement, wrapper dropped", () => {
  assert.equal(p(foldFuncTemps([init("t", wrapped), call(id("x"), id("t"))])), p([call(id("x"), fn)]));
});
test("foldFuncTemps: a temp read twice stays", () => {
  const b = [init("t", fn), call(id("t")), call(id("t"))];
  assert.equal(foldFuncTemps(b), b);
});
test("foldFuncTemps: a temp read only by a later statement stays", () => {
  const b = [init("t", fn), call(id("x")), call(id("t"))];
  assert.equal(foldFuncTemps(b), b);
});
test("foldFuncTemps: `x = t` is a NamedEvaluation position and stays", () => {
  const b = [init("t", wrapped), { k: "expr", expr: { k: "assign", target: id("x"), value: id("t") } } as Stmt];
  assert.equal(foldFuncTemps(b), b);
});
test("foldFuncTemps: a non-function value stays", () => {
  const b = [init("t", id("y")), call(id("t"))];
  assert.equal(foldFuncTemps(b), b);
});
test("foldFuncTemps: a bare anonymous function is named by its `let` and stays", () => {
  const b = [init("t", fn), call(id("t"))];
  assert.equal(foldFuncTemps(b), b);
});
test("foldFuncTemps: a self-named function expression folds", () => {
  const named = { ...(fn as object), name: "_fn7" } as Expr;
  assert.equal(p(foldFuncTemps([init("t", named), call(id("t"))])), p([call(named)]));
});
test("foldFuncTemps: a `(0, x)` sequence that is not a function stays", () => {
  const b = [init("t", { k: "seq", exprs: [{ k: "lit", text: "0" }, id("y")] } as Expr), call(id("t"))];
  assert.equal(foldFuncTemps(b), b);
});
test("checkTemplate: a closure reading a constructor local is refused R-IN1", () => {
  const cap = { k: "func", name: null, params: [], body: [{ k: "return", arg: id("t") }] } as Expr;
  assert.throws(() => checkTemplate([init("t", id("y")), call(cap)]), /R-IN1|nested function|func/);
  assert.doesNotThrow(() => checkTemplate([init("t", id("y")), call(fn)]));
});
test("checkTemplate: the same-frame resume dispatcher is refused R-IN1", () => {
  assert.throws(() => checkTemplate([call({ ...(fn as object), sameFrame: true } as Expr)]));
});
