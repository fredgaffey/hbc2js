// findings row 18 follow-up (putown-define-1221): src/emit/own-define-demote.ts
// demotes an own define onto a key the fresh literal already owns as a data
// property back to `o.k = v`, and only when nothing can reach the object.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { defineAssign, id, lit, member } from "../../../src/emit/ast.ts";
import { demoteShadowedDefines, keyString } from "../../../src/emit/own-define-demote.ts";
import { printProgram } from "../../../src/emit/print.ts";

const obj = (...keys: string[]): Expr => ({ k: "object", props: keys.map((key) => ({ key, computed: key.startsWith('"'), value: lit("null") })) });
const init = (name: string, value: Expr): Stmt => ({ k: "init", kind: "let", name, value });
const def = (o: string, key: string, v: Expr = id("v")): Stmt => defineAssign(key.startsWith('"') ? member(id(o), lit(key), true) : member(id(o), lit(key), false), v);
const set = (o: string, key: string, v: Expr = id("v")): Stmt => ({ k: "expr", expr: { k: "assign", target: member(id(o), lit(key), false), value: v } });
const fn = (body: Stmt[]): Stmt => ({ k: "func", name: "f", params: [], body });
const call = (name: string, ...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id(name), args } });
/** Which statements of `f`'s body are still flagged defines. */
const flags = (body: Stmt[]): boolean[] => {
  const out = demoteShadowedDefines(fn(body)) as unknown as { body: Stmt[] };
  return out.body.map((s) => s.k === "expr" && s.expr.k === "assign" && s.expr.define === true);
};

test("own-define-demote: a key the literal owns is demoted, an unknown key stays a define", () => {
  assert.deepEqual(flags([init("o", obj("a", '"b-c"')), def("o", "a"), def("o", '"b-c"'), def("o", "z")]), [false, false, false, true]);
});

test("own-define-demote: unrelated statements keep the window open; a define adds its key", () => {
  assert.deepEqual(flags([init("o", obj("a")), call("g", id("x")), def("o", "z"), init("t", id("q")), def("o", "z"), def("o", "a")]), [false, false, true, false, false, false]);
  // a plain store to an owned key keeps the window open; to an unknown key it closes it
  assert.deepEqual(flags([init("o", obj("a")), set("o", "a"), def("o", "a")]), [false, false, false]);
  assert.deepEqual(flags([init("o", obj("a")), set("o", "b"), def("o", "a")]), [false, false, true]);
});

test("own-define-demote: an `x = {…}` assignment opens a window too", () => {
  assert.deepEqual(flags([{ k: "expr", expr: { k: "assign", target: id("o"), value: obj("a") } }, def("o", "a")]), [false, false]);
});

test("own-define-demote: the object escaping in between keeps the define", () => {
  assert.deepEqual(flags([init("o", obj("a")), call("freeze", id("o")), def("o", "a")]), [false, false, true]);
  assert.deepEqual(flags([init("o", obj("a")), def("o", "a", { k: "call", callee: id("g"), args: [id("o")] })]), [false, true]);
  assert.deepEqual(flags([init("o", obj("a")), call("eval", lit('"1"')), def("o", "a")]), [false, false, true]);
  assert.deepEqual(flags([init("o", obj("a")), { k: "raw", text: "h()" } as Stmt, def("o", "a")]), [false, false, true]);
  // a non-simple statement (control flow) ends the window
  assert.deepEqual(flags([init("o", obj("a")), { k: "if", test: id("c"), then: [], else: [] }, def("o", "a")]), [false, false, true]);
});

test("own-define-demote: a binding a nested function captures keeps the define", () => {
  const capture = fn([{ k: "return", arg: id("o") }]);
  assert.deepEqual(flags([capture, init("o", obj("a")), call("g"), def("o", "a")]), [false, false, false, true]);
  // ...but a nested function's own list is demoted on its own terms
  const inner = demoteShadowedDefines(fn([fn([init("p", obj("a")), def("p", "a")])])) as unknown as { body: [{ body: Stmt[] }] };
  const s = inner.body[0].body[1]!;
  assert.ok(s.k === "expr" && s.expr.k === "assign" && s.expr.define !== true);
});

test("own-define-demote: `__proto__` is never an owned key; spreads add none", () => {
  assert.equal(keyString("__proto__"), null);
  assert.equal(keyString('"__proto__"'), null);
  assert.equal(keyString("0"), null);
  assert.equal(keyString('"x"'), "x");
  assert.deepEqual(flags([init("o", obj("__proto__")), def("o", '"__proto__"')]), [false, true]);
  assert.deepEqual(flags([init("o", { k: "object", props: [{ k: "spreadProp", arg: id("s") }] }), def("o", "a")]), [false, true]);
});

test("own-define-demote: a demoted define prints as a plain store; nodes in `skip` are left alone", () => {
  const out = demoteShadowedDefines(fn([init("o", obj("a")), def("o", "a")]));
  assert.match(printProgram([out]), /^\s*o\.a = v;$/m);
  const nested = fn([init("o", obj("a")), def("o", "a")]);
  const skipped = demoteShadowedDefines(fn([nested]), new WeakSet([nested])) as unknown as { body: Stmt[] };
  assert.equal(skipped.body[0], nested);
});

test("own-define-demote: only a key printed in its own shape matches (a computed `o[a]` is a dynamic key, never `a`)", () => {
  const dyn: Stmt = defineAssign(member(id("o"), lit("a"), true), id("v"));
  const out = demoteShadowedDefines(fn([init("o", obj("a")), dyn])) as unknown as { body: Stmt[] };
  assert.equal(out.body[1], dyn);
});

test("own-define-demote (print): a define in a member-object position needs no parentheses", () => {
  const e: Expr = { k: "member", obj: { k: "assign", target: member(id("o"), lit("a"), false), value: id("v"), define: true }, prop: lit("length"), computed: false };
  assert.match(printProgram([{ k: "expr", expr: e }]), /^__hbc_defineOwn\(o, "a", v\)\.length;$/m);
});
