// rtclass-1213 cause B (docs/e2e/ROUNDTRIP-RESIDUAL-1213.md, fixture 921):
// R3a accepts any non-member, non-optional-chain callee with a proven
// undefined `this` (spec 04 section 4, "R3a any-callee"). `Reflect.apply(F,
// undefined, [a...])` evaluates `F` then the args, exactly as `F(a...)`
// does; the only effects dropped are the `Reflect`/`.apply` reads every
// R3a rewrite already drops. Exclusions: a bare `eval` callee (it would
// print as a direct eval) and an optional chain (it would extend the chain
// and short-circuit instead of throwing). Hand-built ASTs only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Script } from "node:vm";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { printProgram } from "../../../src/emit/print.ts";
import { check } from "../../../src/passes/call-shape/check.ts";
import { classifyNode, match } from "../../../src/passes/call-shape/match.ts";
import { rewrite } from "../../../src/passes/call-shape/rewrite.ts";
import type { PassContext } from "../../../src/passes/types.ts";

const UNDEF: Expr = lit("undefined");
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const call = (callee: Expr, args: readonly Expr[]): Expr => ({ k: "call", callee, args });
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const reflectApply = (F: Expr, T: Expr, args: readonly Expr[]): Expr => call(member(id("Reflect"), "apply"), [F, T, { k: "array", elements: args }]);

function ctxFor(fnBody: readonly Stmt[]): PassContext {
  return {
    analysis: null as unknown as PassContext["analysis"],
    functionIndex: 0,
    cfg: {} as PassContext["cfg"],
    hbcVersion: 94,
    layoutClass: "hbc94" as PassContext["layoutClass"],
    applied: [],
    diagnostic: () => {},
    fnBody,
  };
}

/** Run match -> rewrite -> check on one statement and return the printed result. */
function fuse(F: Expr, args: readonly Expr[]): string {
  const before: readonly Stmt[] = [exprStmt(reflectApply(F, UNDEF, args))];
  const ctx = ctxFor(before);
  const m = match(before, ctx);
  assert.ok(m !== null, "expected a match");
  assert.equal(m.data.rule, "R3a");
  const after = rewrite(m);
  assert.deepEqual(check(before, after, ctx), { ok: true });
  const s = after[0]!;
  assert.ok(s.k === "expr" && s.expr.k === "call" && s.expr.callee === F, "the callee is the source node itself");
  return printProgram(after).trim();
}

test("rtclass-1213 cause B: a call-result callee `g(a)` fuses to `g(a)(b)` (R3a)", () => {
  assert.equal(fuse(call(id("g"), [id("a")]), [id("b")]), "g(a)(b);");
});

test("rtclass-1213 cause B: Metro's `r(d[1])(x)` shape fuses (R3a)", () => {
  const d1: Expr = { k: "member", obj: id("d"), prop: lit("1"), computed: true };
  assert.equal(fuse(call(id("r"), [d1]), [id("x")]), "r(d[1])(x);");
});

test("rtclass-1213 cause B: a `new` callee keeps its own argument list: `new G()(b)`", () => {
  assert.equal(fuse({ k: "new", callee: id("G"), args: [] }, [id("b")]), "new G()(b);");
});

test("rtclass-1213 cause B: a function-expression callee in statement position is parenthesised", () => {
  const fn: Expr = { k: "func", name: null, params: [], body: [] } as unknown as Expr;
  const out = fuse(fn, [id("b")]);
  // `(function () {}(b));` or `(function () {})(b);`: either is a call of
  // the function expression, never a declaration followed by `(b)`.
  assert.ok(out.startsWith("(function"), out);
  assert.match(out, /\(b\)\)?;$/);
  new Script(out); // parses as one expression statement
});

test("rtclass-1213 cause B: sequence, conditional and assignment callees are parenthesised", () => {
  assert.equal(fuse({ k: "seq", exprs: [lit("0"), id("f")] }, [id("b")]), "(0, f)(b);");
  assert.equal(fuse({ k: "cond", test: id("c"), then: id("f"), else: id("g") }, [id("b")]), "(c ? f : g)(b);");
  assert.equal(fuse({ k: "assign", target: id("r1"), value: id("f") }, [id("b")]), "(r1 = f)(b);");
});

test("rtclass-1213 cause B: a bare `eval` callee is refused (it would become a direct eval)", () => {
  assert.deepEqual(classifyNode(reflectApply(id("eval"), UNDEF, [id("s")]), []), { ok: false, reason: "impure-callee" });
  const globalEval: Expr = { k: "ident", name: "eval", global: true };
  assert.deepEqual(classifyNode(reflectApply(globalEval, UNDEF, [id("s")]), []), { ok: false, reason: "impure-callee" });
});

test("rtclass-1213 cause B: an optional-chain callee is refused (it would short-circuit instead of throwing)", () => {
  const optcall: Expr = { k: "optcall", callee: id("f"), args: [], thisIsBase: false };
  const optmember: Expr = { k: "optmember", obj: id("a"), prop: lit("b"), computed: false };
  for (const F of [optcall, optmember, call(optmember, []), call(member(optcall, "p"), [])]) {
    const v = classifyNode(reflectApply(F, UNDEF, [id("x")]), []);
    assert.equal(v.ok, false, JSON.stringify(F));
  }
});

test("rtclass-1213 cause B: a call-result callee with an unproven `this` is still refused", () => {
  const v = classifyNode(reflectApply(call(id("g"), [id("a")]), id("o"), [id("b")]), []);
  assert.equal(v.ok, false);
});
