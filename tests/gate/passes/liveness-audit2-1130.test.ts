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

// ---- semantic oracle for whole-frame rungs: print before/after, run both
// under every (c, f-throws) combination, compare the result.
import { printProgram } from "../../../src/emit/print.ts";
import { match as rsMatch } from "../../../src/passes/reg-split/match.ts";
import { rewrite as rsRewrite } from "../../../src/passes/reg-split/rewrite.ts";
import { check as rsCheck } from "../../../src/passes/reg-split/check.ts";
const runJs = (body: readonly Stmt[], c: boolean, throws: boolean): string => {
  const src = printProgram(body);
  const fn = new Function("c", "f", "g", "x", src) as (c: boolean, f: () => unknown, g: (v: unknown) => unknown, x: unknown) => unknown;
  const log: unknown[] = [];
  try {
    log.push(fn(c, () => { if (throws) throw new Error("t"); return "f"; }, (v) => { log.push(v); return v; }, "x"));
  } catch (e) { log.push(`threw ${(e as Error).message}`); }
  return JSON.stringify(log);
};
const sameBehaviour = (before: readonly Stmt[], after: readonly Stmt[]): boolean => {
  for (const c of [true, false]) for (const t of [true, false]) if (runJs(before, c, t) !== runJs(after, c, t)) return false;
  return true;
};
const decl = (...names: string[]): Stmt => ({ k: "decl", kind: "let", names } as Stmt);
// Each: an old r2 value, a nested overwrite, then a read that may see either.
const nestedShapes = (): readonly (readonly [string, readonly Stmt[]])[] => {
  const head = [decl("r2"), asg("r2", lit("1")), ex(call("g", [id("r2")]))];
  return [
    ["conditional overwrite", [...head, ifs(id("c"), [asg("r2", lit("9"))]), ret(id("r2"))]],
    ["loop body that may run zero times", [...head, { k: "while", test: id("c"), body: [asg("r2", lit("9")), { k: "break", label: null }], label: null } as Stmt, ret(id("r2"))]],
    ["try block that may throw first", [...head, { k: "try", block: [ex(call("f", [])), asg("r2", lit("9"))], param: "e", handler: [] } as Stmt, ret(id("r2"))]],
    ["try block, handler reads", [...head, { k: "try", block: [ex(call("f", [])), asg("r2", lit("9")), ex(call("f", []))], param: "e", handler: [ret(id("r2"))] } as Stmt, ret(lit("0"))]],
    ["one switch case", [...head, { k: "switch", disc: id("c"), cases: [{ test: lit("true"), body: [asg("r2", lit("9")), { k: "break", label: null }] }], label: null } as Stmt, ret(id("r2"))]],
    ["read after the nested list ends", [...head, { k: "labeled", label: "L0", body: [ifs(id("c"), [asg("r2", lit("9")), { k: "break", label: "L0" }]), asg("r2", lit("5"))] } as Stmt, ret(id("r2"))]],
    ["dead first web (control)", [...head, asg("r2", lit("2")), ifs(id("c"), [asg("r2", lit("9"))]), ret(id("r2"))]],
  ];
};
test("liveaudit2-1130: reg-split keeps every nested-overwrite shape's behaviour", () => {
  let split = 0;
  for (const [name, body] of nestedShapes()) {
    const ctx = ctxOf(body);
    const m = rsMatch(body, ctx);
    if (m === null) continue;
    const after = rsRewrite(m);
    split++;
    assert.ok(sameBehaviour(body, after), `${name}:\n${printProgram(after)}`);
    assert.equal(rsCheck(body, after, ctx).ok, true, name);
  }
  assert.ok(split >= 1, "control: the dead first web splits");
});
test("liveaudit2-1130: reg-split check rejects splitting a switch-case overwrite from the old value", () => {
  const body = nestedShapes().find(([n]) => n === "one switch case")![1];
  const sw = body[3] as Extract<Stmt, { k: "switch" }>;
  // The unsound split the matcher produced before the fix.
  const after: readonly Stmt[] = [decl("r2", "r2_2"), ...body.slice(1, 3), { ...sw, cases: [{ test: lit("true"), body: [asg("r2_2", lit("9")), { k: "break", label: null } as Stmt] }] }, ret(id("r2_2"))];
  assert.equal(sameBehaviour(body, after), false, "the split is observable");
  assert.equal(rsCheck(body, after, ctxOf(body)).ok, false);
});
