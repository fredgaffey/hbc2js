// liveaudit2-1130: the second sweep of the "a write/end inside a nested
// construct is a kill" family over the dead-value helpers liveaudit-1130 did
// not reach. Hand-built ASTs: a conditional overwrite then read, a loop body
// that may run zero times, a try block that may throw first, one switch case,
// and a read after the enclosing nested list ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { foldInBody } from "../../../src/passes/private-fields/match.ts";
import { check as pfCheck } from "../../../src/passes/private-fields/check.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { droppedExceptionLiveWrite } from "../../../src/passes/ast.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const call = (callee: string, args: readonly Expr[]): Expr => ({ k: "call", callee: id(callee), args });
const asg = (target: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(target), value } });
const ex = (e: Expr): Stmt => ({ k: "expr", expr: e });
const ret = (arg: Expr): Stmt => ({ k: "return", arg });
const ifs = (test: Expr, then: readonly Stmt[]): Stmt => ({ k: "if", test, then, else: [] });
const ctxOf = (fnBody: readonly Stmt[]): PassContext => ({ functionIndex: 0, fnBody, applied: [], diagnostic: () => {}, analysis: {}, cfg: {}, hbcVersion: 94, layoutClass: "C" }) as unknown as PassContext;

// ---- (1) private-fields: the v98 double-init guard's brand-test register.
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const brandTest: Expr = { k: "bin", op: "!==", left: { k: "call", callee: member(id("Reflect"), "getOwnPropertyDescriptor"), args: [{ k: "this" }, id("_e0_0")] }, right: lit("undefined") };
const guard = (reg: string): readonly Stmt[] => [
  asg(reg, brandTest),
  ifs(id(reg), [ex(call("__hbc_b_throwTypeError", [lit('"Cannot initialize private field twice."')])), { k: "throw", arg: id("r6") }]),
];
const install: Stmt = ex({
  k: "call",
  callee: member(id("Object"), "defineProperty"),
  args: [{ k: "this" }, id("_e0_0"), { k: "object", props: ([["value", lit("1")], ["writable", lit("true")], ["enumerable", lit("false")], ["configurable", lit("false")]] as const).map(([key, value]) => ({ key, computed: false, value })) } as Expr],
});
// The guard + install nested in an if arm / labelled block; `r2` (the brand
// test's register) is read after that nested list ends.
const nestedGuard = (readAfter: boolean): readonly (readonly [string, readonly Stmt[]])[] => [
  ["if arm", [ifs(id("c"), [...guard("r2"), install]), ...(readAfter ? [ret(id("r2"))] : [])]],
  ["labelled block", [{ k: "labeled", label: "L0", body: [...guard("r2"), install, { k: "break", label: "L0" }] } as Stmt, ...(readAfter ? [ret(id("r2"))] : [])]],
];
const keepsBrandTest = (out: { body: readonly Stmt[] } | null): boolean => out === null || JSON.stringify(out.body).includes("getOwnPropertyDescriptor");

test("liveaudit2-1130: private-fields deadAfter looks past the end of a nested list", () => {
  for (const [name, body] of nestedGuard(false)) assert.equal(keepsBrandTest(foldInBody(body, "_e0_0", "#x", true)), false, `control (${name}): no later read, the guard goes`);
  for (const [name, body] of nestedGuard(true)) assert.ok(keepsBrandTest(foldInBody(body, "_e0_0", "#x", true)), name);
});

test("liveaudit2-1130: private-fields deadAfter sees a handler read of the brand register", () => {
  const body: readonly Stmt[] = [{ k: "try", block: [...guard("r2"), install, ex(call("f", []))], param: "e", handler: [ret(id("r2"))] } as Stmt];
  assert.ok(keepsBrandTest(foldInBody(body, "_e0_0", "#x", true)));
});

test("liveaudit2-1130: private-fields check rejects deleting a brand-test store read after its nested list", () => {
  const classOf = (ctor: readonly Stmt[]): readonly Stmt[] => [
    asg("_e0_0", call("Symbol", [lit('"#x"')])),
    asg("r0", { k: "class", name: "C", superClass: null, members: [{ kind: "method", static: false, computed: false, key: id("constructor"), value: { k: "func", name: null, params: [], body: ctor } as unknown as Expr }] }),
  ];
  const before = classOf([ifs(id("c"), [...guard("r2"), install]), ret(id("r2"))]);
  // The unsound fold: the guard and its store gone from the if arm.
  const after = classOf([ifs(id("c"), [install]), ret(id("r2"))]);
  const r = pfCheck(before, after, ctxOf(before));
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /brand-test store of r2/);
});

// ---- (2) method-read: `assigned === reg` was a kill even on the exception
// edge -- the call may throw after the work wrote `r3`, and the handler reads it.
import { deadAfter as methodReadDeadAfter, matchSite as methodReadSite } from "../../../src/passes/method-read/match.ts";
import { check as mrCheck } from "../../../src/passes/method-read/check.ts";
const mrBlock = (): Stmt[] => [
  asg("r1", member(id("r2"), "m")),
  asg("r3", id("x")),
  asg("r3", { k: "call", callee: member(id("Reflect"), "apply"), args: [id("r1"), id("r2"), { k: "array", elements: [id("r3")] }], methodRead: true } as Expr),
];
test("liveaudit2-1130: method-read deadAfter's own-overwrite kill ignores no handler read", () => {
  const block = mrBlock();
  const body: readonly Stmt[] = [{ k: "try", block, param: "e", handler: [ret(id("r3"))] } as Stmt];
  assert.equal(methodReadDeadAfter(block, body, 0, 2, "r3", "r3"), false);
  assert.equal(methodReadDeadAfter(block, block, 0, 2, "r3", "r3"), true, "control: no try");
  const site = methodReadSite(block, body);
  assert.ok(site === null || droppedExceptionLiveWrite(body, block, site.stmts) === null, "the fused site keeps r3's write");
  assert.notEqual(methodReadSite(block, block), null, "control: fused at top level");
});
test("liveaudit2-1130: method-read check rejects a fold that drops a handler-live write", () => {
  const block = mrBlock();
  const body: readonly Stmt[] = [{ k: "try", block, param: "e", handler: [ret(id("r1"))] } as Stmt];
  const after: readonly Stmt[] = [asg("r3", { k: "call", callee: member(id("r2"), "m"), args: [id("x")] })];
  const r = mrCheck(block, after, ctxOf(body));
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /handler can read/);
});
