// Spec 37 §5.2 classifier (tools/types/classify.ts), frozen on the diagnostics
// the §6 experiment (E1) actually produced.
import test from "node:test";
import assert from "node:assert/strict";
import { classify, isRegisterLike, writtenAsProperty, type DiagFacts } from "../../../tools/types/classify.ts";

const base: DiagFacts = { code: 2322, spanText: "x", inSource: false, inHelper: false, relatedInLib: false, syntactic: false, nameWrittenAsProperty: false };
const c = (o: Partial<DiagFacts>) => classify({ ...base, ...o });

test("precedence: source-faithful, then helper, then library boundary", () => {
  assert.equal(c({ code: 2304, inSource: true, inHelper: true, relatedInLib: true }), "A");
  assert.equal(c({ code: 2304, inHelper: true, relatedInLib: true }), "S");
  assert.equal(c({ code: 2304, relatedInLib: true }), "L");
  assert.equal(c({ code: 2698 }), "A");
});

test("unbound names, duplicates and const reassignment are D unless the name is a global-object property", () => {
  for (const code of [2304, 2552, 2588, 2300, 2451]) assert.equal(c({ code }), "D", `TS${code}`);
  assert.equal(c({ code: 2304, spanText: "Dyn314", nameWrittenAsProperty: true }), "G-global");
  assert.equal(c({ code: 2367, nameWrittenAsProperty: true }), "D");
});

test("syntax errors are D; semantic TS1xxx follow the register rule (E1: TS1345 on r0)", () => {
  assert.equal(c({ code: 1005, syntactic: true, spanText: "r0" }), "D");
  assert.equal(c({ code: 1345, spanText: "r0" }), "G-register");
  assert.equal(c({ code: 1345, spanText: "flag" }), "D");
  assert.equal(c({ code: 1999, spanText: "flag" }), "D");
  assert.equal(c({ code: 2000, spanText: "flag" }), "G-other");
  assert.equal(c({ code: 1000, spanText: "flag" }), "D");
  assert.equal(c({ code: 999, spanText: "flag" }), "G-other");
});

test("calls, no-overlap comparisons and use-before-assign are D unless a register explains them", () => {
  for (const code of [2349, 2722, 2367, 2448, 2454]) {
    assert.equal(c({ code, spanText: "r1" }), "G-register", `TS${code} r1`);
    assert.equal(c({ code, spanText: "print2" }), "D", `TS${code} print2`);
  }
});

test("assignability is a gap: register or other", () => {
  for (const code of [2322, 2345, 2362, 2363, 2365]) {
    assert.equal(c({ code, spanText: "r12_3" }), "G-register");
    assert.equal(c({ code, spanText: "count" }), "G-other");
  }
});

test("missing property: this.x is G-field, anything else G-shape; TS7xxx is implicit-any", () => {
  assert.equal(c({ code: 2339, spanText: "this.label" }), "G-field");
  assert.equal(c({ code: 2339, spanText: "this . label" }), "G-field");
  assert.equal(c({ code: 2339, spanText: "obj.b" }), "G-shape");
  assert.equal(c({ code: 2339, spanText: "self.this.b" }), "G-shape");
  assert.equal(c({ code: 7006 }), "G-implicit");
  assert.equal(c({ code: 6999 }), "G-other");
  assert.equal(c({ code: 7000 }), "G-implicit");
  assert.equal(c({ code: 8000 }), "G-other");
});

test("isRegisterLike matches emitter register names only", () => {
  for (const t of ["r1", "r12_3", "r12_34", "r1(x)", "f(r0)", "$.r2"]) assert.equal(isRegisterLike(t), true, t);
  for (const t of ["arr2", "r", "rx1", "r1x", "_r1", "$r1", "r1$", "print2", "r1_x"]) assert.equal(isRegisterLike(t), false, t);
});

test("writtenAsProperty: a defineProperty key or a member assignment, never a comparison", () => {
  assert.equal(writtenAsProperty('Object.defineProperty(globalThis, "g", d)', "g"), true);
  assert.equal(writtenAsProperty("o['g'] = 1", "g"), true);
  assert.equal(writtenAsProperty("r0.Dyn314 = f;", "Dyn314"), true);
  assert.equal(writtenAsProperty("r0.Dyn314=f;", "Dyn314"), true);
  assert.equal(writtenAsProperty("r0.Dyn314 == f;", "Dyn314"), false);
  assert.equal(writtenAsProperty("r0.Dyn3145 = f;", "Dyn314"), false);
  assert.equal(writtenAsProperty("Dyn314 = f;", "Dyn314"), false);
  assert.equal(writtenAsProperty("r0.a$b = f;", "a$b"), true);
  assert.equal(writtenAsProperty("r0.aXb = f;", "a$b"), false);
  assert.equal(writtenAsProperty("r0.g = 1", "a.b"), false);
  assert.equal(writtenAsProperty("x.aXb = 1", "a.b"), false);
  assert.equal(writtenAsProperty('k = "a.b"', "a.b"), false);
  assert.equal(writtenAsProperty("r0.Dyn314  = f;", "Dyn314"), true);
});
