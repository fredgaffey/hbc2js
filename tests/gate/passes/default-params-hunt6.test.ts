// hunt6-1214: two default-params miscompiles found by adversarial probing
// (fixtures 1050/1051). Both came out of `collapseToIife`, the path that
// wraps a multi-statement default in a zero-argument IIFE with its own `let`.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { p } from "../../../src/emit/ast.ts";
import { classifyFunc } from "../../../src/passes/default-params/match.ts";
import type { FuncLike } from "../../../src/passes/default-params/match.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const UNDEF: Expr = lit("undefined");
const assign = (target: Expr, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target, value } });
const argAt = (k: number): Expr => ({ k: "member", obj: { k: "argumentsObject" }, prop: lit(String(k)), computed: true });
const brk = (label: string): Stmt => ({ k: "break", label });
const guardIf = (rX: string, u: Expr, label: string): Stmt => ({ k: "if", test: { k: "bin", op: "!==", left: id(rX), right: u }, then: [brk(label)], else: [] });

test("hunt6-1214 (fixture 1050): a default that assigns an earlier parameter's register is not collapsed to an IIFE-local temp", () => {
  // `function f6(a, b = (a = 3)) { return a + ':' + b; }` at v99: `a` lives
  // in r4 (`r4 = a1`); the default writes r4 = 3 and the body reads r4 after
  // the prologue. An IIFE `let r4` would shadow it and drop the write.
  const body: Stmt[] = [
    { k: "decl", kind: "let", names: ["r3", "r4"] },
    { k: "labeled", label: "L0", body: [assign(id("r4"), id("a1")), assign(id("r3"), argAt(1)), guardIf("r3", UNDEF, "L0"), assign(id("r4"), lit("3")), assign(id("r3"), id("r4")), brk("L0")] },
    { k: "return", arg: { k: "bin", op: "+", left: { k: "bin", op: "+", left: id("r4"), right: lit('":"') }, right: id("r3") } },
  ];
  const F: FuncLike = { name: "f6", params: [p("a1")], body };
  assert.deepEqual(classifyFunc(F).defaults, []);
});

test("hunt6-1214 (fixture 1051): a default reading `arguments` is not moved into a `function` IIFE (its own `arguments`)", () => {
  // `function f5(a = arguments.length) {}` with a temp: the IIFE would see
  // its own zero-length `arguments`, not the caller's.
  const body: Stmt[] = [
    { k: "decl", kind: "let", names: ["r1", "r2"] },
    { k: "labeled", label: "L0", body: [assign(id("r1"), argAt(0)), guardIf("r1", UNDEF, "L0"), assign(id("r2"), { k: "member", obj: { k: "argumentsObject" }, prop: lit('"length"'), computed: true }), assign(id("r1"), { k: "bin", op: "+", left: id("r2"), right: id("r2") }), brk("L0")] },
    { k: "return", arg: id("r1") },
  ];
  const F: FuncLike = { name: "f5", params: [], body };
  assert.deepEqual(classifyFunc(F).defaults, []);
});

test("hunt6-1214: a default whose temp reads `this` is not moved into a `function` IIFE either", () => {
  const body: Stmt[] = [
    { k: "decl", kind: "let", names: ["r1", "r2"] },
    { k: "labeled", label: "L0", body: [assign(id("r1"), argAt(0)), guardIf("r1", UNDEF, "L0"), assign(id("r2"), { k: "this" }), assign(id("r1"), { k: "bin", op: "+", left: id("r2"), right: id("r2") }), brk("L0")] },
    { k: "return", arg: id("r1") },
  ];
  const F: FuncLike = { name: "f7", params: [], body };
  assert.deepEqual(classifyFunc(F).defaults, []);
});

test("hunt6-1214: a temp that is dead after the prologue still collapses to an IIFE (no regression)", () => {
  const body: Stmt[] = [
    { k: "decl", kind: "let", names: ["r1", "r2", "r3"] },
    { k: "labeled", label: "L0", body: [assign(id("r1"), argAt(0)), guardIf("r1", UNDEF, "L0"), assign(id("r2"), lit('"!"')), assign(id("r3"), { k: "bin", op: "+", left: id("r2"), right: id("r2") }), assign(id("r2"), lit("1")), assign(id("r1"), { k: "bin", op: "+", left: id("r3"), right: id("r2") }), brk("L0")] },
    assign(id("r2"), lit("0")),
    { k: "return", arg: { k: "bin", op: "+", left: id("r1"), right: id("r2") } },
  ];
  const F: FuncLike = { name: "f8", params: [], body };
  const { defaults } = classifyFunc(F);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0]!.init.k, "call");
});
