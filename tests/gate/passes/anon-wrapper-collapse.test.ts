// fix1090-1214 (docs/specs/passes/05-fn-naming.md section 4a, the empty
// name): `(0, function () {...})` keeps `.name` "" anywhere; where no context
// names an anonymous function, `collapseAnonWrappers` prints the bare one.
// Each case reads `.name` back by running the printed program in Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { collapseAnonWrappers, nameOnlyExpr, printProgram, unwrapNameOnly } from "../../../src/passes/ast.ts";
import { inlineAt } from "../../../src/passes/closure-inline/rewrite.ts";
import { classify, findSite } from "../../../src/passes/closure-inline/match.ts";

const fn = (): Expr & { k: "func" } => ({ k: "func", name: null, params: [], body: [{ k: "return", arg: lit("7") }] });
const w = (): Expr => nameOnlyExpr("", fn());
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const expr = (e: Expr): Stmt => ({ k: "expr", expr: e });
const isBare = (e: Expr | undefined): boolean => e !== undefined && e.k === "func" && e.name === null;
const isWrapped = (e: Expr | undefined): boolean => e !== undefined && unwrapNameOnly(e)?.raw === "";

function names(list: readonly Stmt[], read: string): unknown {
  return new Function(`${printProgram(list)}\nreturn ${read};`)();
}

test("nameOnlyExpr(\"\") is the comma form and unwrapNameOnly reads it back; a named function or a non-zero lead is not the form", () => {
  const e = w();
  assert.equal(e.k, "seq");
  assert.deepEqual(unwrapNameOnly(e), { raw: "", fn: fn() });
  assert.equal(unwrapNameOnly({ k: "seq", exprs: [lit("1"), fn()] }), null);
  assert.equal(unwrapNameOnly({ k: "seq", exprs: [lit("0"), { ...fn(), name: "g" }] }), null);
  assert.equal(names([{ k: "init", kind: "var", name: "x", value: e }], "x.name"), "");
});

test("collapse: call argument, callee, new argument, array element, member-assignment value and return value lose the wrapper", () => {
  const list: readonly Stmt[] = [
    { k: "init", kind: "var", name: "o", value: { k: "object", props: [] } },
    { k: "init", kind: "var", name: "keep", value: { k: "array", elements: [] } },
    expr({ k: "call", callee: member(id("keep"), "push"), args: [w()] }),
    expr({ k: "call", callee: w(), args: [] }),
    expr({ k: "new", callee: id("Array"), args: [w()] }),
    { k: "init", kind: "var", name: "arr", value: { k: "array", elements: [w()] } },
    expr({ k: "assign", target: member(id("o"), "k"), value: w() }),
    { k: "func", name: "ret", params: [], body: [{ k: "return", arg: w() }] },
  ];
  const out = collapseAnonWrappers(list);
  const call = (out[2] as { expr: Extract<Expr, { k: "call" }> }).expr;
  assert.ok(isBare(call.args[0]), "call argument");
  assert.ok(isBare((out[3] as { expr: Extract<Expr, { k: "call" }> }).expr.callee), "callee");
  assert.ok(isBare((out[4] as { expr: Extract<Expr, { k: "new" }> }).expr.args[0]), "new argument");
  assert.ok(isBare(((out[5] as { value: Extract<Expr, { k: "array" }> }).value).elements[0]), "array element");
  assert.ok(isBare((out[6] as { expr: Extract<Expr, { k: "assign" }> }).expr.value), "member assignment");
  const ret = (out[7] as Extract<Stmt, { k: "func" }>).body[0] as Extract<Stmt, { k: "return" }>;
  assert.ok(isBare(ret.arg ?? undefined), "return value");
  assert.deepEqual(names(out, "[keep[0].name, arr[0].name, o.k.name, ret().name]"), ["", "", "", ""]);
});

test("no collapse where NamedEvaluation applies: var initialiser, identifier assignment, object property", () => {
  const list: readonly Stmt[] = [
    { k: "init", kind: "var", name: "a", value: w() },
    { k: "decl", kind: "let", names: ["b"] },
    expr({ k: "assign", target: id("b"), value: w() }),
    { k: "init", kind: "var", name: "c", value: { k: "object", props: [{ key: "p", computed: false, value: w() }] } },
  ];
  const out = collapseAnonWrappers(list);
  assert.equal(out, list, "nothing to collapse: the same list comes back");
  assert.deepEqual(names(out, "[a.name, b.name, c.p.name]"), ["", "", ""]);
});

test("collapse with `only` touches just the given wrapper nodes", () => {
  const mine = w();
  const list: readonly Stmt[] = [expr({ k: "call", callee: id("String"), args: [mine, w()] })];
  const call = (collapseAnonWrappers(list, new Set([mine]))[0] as { expr: Extract<Expr, { k: "call" }> }).expr;
  assert.ok(isBare(call.args[0]));
  assert.ok(isWrapped(call.args[1]));
});

test("closure-inline places an empty-name declaration into a call argument as the bare function", () => {
  const body: readonly Stmt[] = [
    { k: "init", kind: "var", name: "_fn3", value: w() },
    { k: "init", kind: "var", name: "keep", value: { k: "array", elements: [] } },
    expr({ k: "call", callee: member(id("keep"), "push"), args: [id("_fn3")] }),
  ];
  const out = inlineAt(body, { names: ["_fn3"] } as unknown as Parameters<typeof inlineAt>[1]);
  const call = (out[1] as { expr: Extract<Expr, { k: "call" }> }).expr;
  assert.ok(isBare(call.args[0]));
  assert.equal(names(out, "keep[0].name"), "");
});

test("closure-inline moves an empty-name generator or async declaration like any other (integrate-1218: Babel's (0, helper)(_fnN))", () => {
  for (const flag of [{ generator: true as const }, { async: true as const }]) {
    const gen = { ...fn(), ...flag };
    const body: readonly Stmt[] = [
      { k: "init", kind: "var", name: "_fn3", value: nameOnlyExpr("", gen) },
      expr({ k: "call", callee: id("helper"), args: [id("_fn3")] }),
    ];
    assert.equal(classify(body as Stmt[], 0).ok, false); // not a `func` statement: classify reads only those
    const site = findSite(body);
    assert.deepEqual(site?.names, ["_fn3"], JSON.stringify(flag));
    const call = (inlineAt(body, site!)[0] as { expr: Extract<Expr, { k: "call" }> }).expr;
    const placed = call.args[0] as Expr & { k: "func" };
    assert.equal(placed.k, "func");
    assert.equal(placed.generator === true, flag.generator === true);
    assert.equal(placed.async === true, "async" in flag);
  }
});
