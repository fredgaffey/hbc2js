// Design C acceptance (design: burn-1213/design/clospos-redesign.md section 3.C
// "Test-first acceptance" item 1, plus spec33-divergence.md section 2 guard).
// NOT IMPLEMENTED: these are `todo` until Fred decides on design C. Today
// closure-inline refuses every declaration that has a store (`declaration-store`),
// so the positive case fails and the refusals pass for a different reason.
// Hand-built sites, same helpers as closure-inline.test.ts; the `fn#N` comment
// plus the entry set stand in for the bytecode prologue evidence (condition 5).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { analyze } from "../../../src/passes/closure-inline/match.ts";

const TODO = { todo: "design C (clospos-redesign.md 3.C) awaits Fred's decision" };
const fn = (name: string, index: number, body: readonly Stmt[] = [{ k: "return", arg: lit("1") } as Stmt]): Stmt =>
  ({ k: "func", name, params: [], body: [{ k: "comment", text: `fn#${index} "x"` } as Stmt, ...body] });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const store = (target: string, value: Expr): Stmt => exprStmt({ k: "assign", target: id(target), value });
const callOf = (...args: Expr[]): Stmt => exprStmt({ k: "call", callee: id("use"), args });
const verdict = (body: readonly Stmt[], entry: readonly number[]): string => analyze(body, new Set(entry)).get("_fn5")!;

test("closure-inline design C: a once-stored env-slot closure created OFF the entry block moves", TODO, () => {
  assert.equal(verdict([fn("_fn5", 5), callOf(id("x")), store("_e0_1", id("_fn5"))], []), "ok");
});

test("closure-inline design C: the Babel `(S = N)()` callee shape counts as the store and moves", TODO, () => {
  const callee: Expr = { k: "assign", target: id("_e0_1"), value: id("_fn5") } as Expr;
  assert.equal(verdict([fn("_fn5", 5), callOf(id("x")), exprStmt({ k: "call", callee, args: [] } as Expr)], []), "ok");
});

test("closure-inline design C: a prologue-site closure (entry-created) must not move", TODO, () => {
  assert.equal(verdict([fn("_fn5", 5), store("_e0_1", id("_fn5"))], [5]), "entry-created");
});

test("closure-inline design C: a register store (`r3 = _fn5`) must not move", TODO, () => {
  const v = verdict([fn("_fn5", 5), callOf(id("x")), store("r3", id("_fn5"))], []);
  assert.notEqual(v, "ok");
});

test("closure-inline design C: a helper-argument read (generator/async evidence) must not move", TODO, () => {
  const call = exprStmt({ k: "call", callee: id("__hbc_makeGenerator"), args: [id("_fn5")] });
  assert.equal(verdict([fn("_fn5", 5), call], []), "helper-arg");
});

test("closure-inline design C: a stub whose body still has a generator/async driver must not move (spec33-divergence.md section 2)", TODO, () => {
  const driver = exprStmt({ k: "call", callee: id("__hbc_makeGenerator"), args: [id("_fn6"), { k: "this" } as Expr, id("arguments")] });
  const stub = fn("_fn5", 5, [{ k: "return", arg: { k: "call", callee: id("__hbc_makeGenerator"), args: [id("_fn6")] } } as Stmt, driver]);
  assert.notEqual(verdict([stub, callOf(id("x")), store("_e0_1", id("_fn5"))], []), "ok");
});

test("closure-inline design C: a store whose target is read before the site must not move (condition 1)", TODO, () => {
  assert.notEqual(verdict([fn("_fn5", 5), callOf(id("_e0_1")), store("_e0_1", id("_fn5"))], []), "ok");
});

test("closure-inline design C: a moved function that reads/writes its own slot is refused (self-reference guard)", TODO, () => {
  const self = store("_e0_1", lit("null"));
  assert.notEqual(verdict([fn("_fn5", 5, [self]), callOf(id("x")), store("_e0_1", id("_fn5"))], []), "ok");
});
