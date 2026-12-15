// Spec 37 §12.7.1 follow-up (tools/types/pass-through.ts): a parameter whose only uses are being
// passed as a call argument (directly or through plain copies) gets `any`, whatever the AI proposed.
import test from "node:test";
import assert from "node:assert/strict";
import { applyPassThrough, passThroughAt } from "../../../tools/types/pass-through.ts";

const pt = (src: string): string[] => [...passThroughAt(src, src.indexOf("function"))].sort();

test("forwarded-only parameters are pass-through", () => {
  assert.deepEqual(pt(`function f(a1, a2, a3) { g.h(a1, a2, a3); return undefined; }`), ["a1", "a2", "a3"]);
  assert.deepEqual(pt(`function f(a1) { new C(a1); }`), ["a1"]);
  assert.deepEqual(pt(`x = {key: "k", value: function (a1) { let r0; r0 = this; if (!r0._l) { return; } r0._l.s(a1); }}`), ["a1"]);
});

test("forwarding through plain copies, also into closures", () => {
  assert.deepEqual(pt(`function f(a1) { let r4, e0; r4 = a1; e0 = r4; list.forEach(function (x) { cb(x, e0); }); }`), ["a1"]);
  assert.deepEqual(pt(`function f(a1) { const r = a1; g(r); }`), ["a1"]);
});

test("a parameter that is also read keeps its type", () => {
  assert.deepEqual(pt(`function f(a1) { g(a1); return a1.x; }`), []);
  assert.deepEqual(pt(`function f(a1) { g(a1); return a1 + 1; }`), []);
  assert.deepEqual(pt(`function f(a1) { if (a1) { g(a1); } }`), []);
  assert.deepEqual(pt(`function f(a1) { let r; r = a1; g(r); return r.y; }`), []);
  assert.deepEqual(pt(`function f(a1) { g(a1); return a1; }`), []);
  assert.deepEqual(pt(`function f(a1) { a1(); }`), []);
  assert.deepEqual(pt(`function f(a1) { g(a1)[a1]; }`), []);
  assert.deepEqual(pt(`function f(a1) { g({v: a1}); }`), []);
  assert.deepEqual(pt(`function f(a1) { g(...a1); }`), []);
});

test("property names, object keys, copy chains in any order, defaults and methods", () => {
  assert.deepEqual(pt(`function f(a1) { g(a1); return o.a1; }`), ["a1"]);
  assert.deepEqual(pt(`function f(a1) { g(a1); return {a1: 1}; }`), ["a1"]);
  assert.deepEqual(pt(`function f(a1) { let r, s; while (c) { s = r; g(s); r = a1; } }`), ["a1"]);
  assert.deepEqual(pt(`function f(a1, a2 = a1.x) { g(a1); }`), []);
  const m = `class C { m(a1) { g(a1); } }`;
  assert.deepEqual([...passThroughAt(m, m.indexOf("m("))], ["a1"]);
});

test("unused parameters and reassignments are not pass-through", () => {
  assert.deepEqual(pt(`function f(a1) { return 1; }`), []);
  assert.deepEqual(pt(`function f(a1) { a1 = 2; }`), []);
  assert.deepEqual(pt(`function f(a1) { a1 = 2; g(a1); }`), ["a1"]);
});

test("a nested function's own parameter of the same name is not the outer parameter", () => {
  assert.deepEqual(pt(`function f(a1) { g(a1); h(function (a1) { return a1.x; }); }`), ["a1"]);
});

test("applyPassThrough drops only pass-through parameters' types", () => {
  const src = `function f(a1, a2) { g(a1); return a2.x; }`;
  assert.deepEqual(applyPassThrough(src, src.indexOf("function"), { a1: "number", a2: "object" }), { a2: "object" });
  assert.deepEqual(applyPassThrough(src, 999, { a1: "number" }), { a1: "number" });
});
