// Spec 37 §4.4 misleading-rate judge (tools/types/type-kinds.ts) used by E2-AI.
import test from "node:test";
import assert from "node:assert/strict";
import { judge, kinds } from "../../../tools/types/type-kinds.ts";

const k = (t: string) => { const s = kinds(t); return s === null ? null : [...s].sort().join(","); };

test("kinds of primitives, literals, top and nullish", () => {
  assert.equal(k("number"), "number");
  assert.equal(k(" string "), "string");
  assert.equal(k("bigint"), "bigint");
  assert.equal(k("-1"), "number");
  assert.equal(k("'a'"), "string");
  assert.equal(k('"a"'), "string");
  assert.equal(k("`a`"), "string");
  assert.equal(k("true"), "boolean");
  assert.equal(k("false"), "boolean");
  for (const t of ["any", "mixed", "unknown", "*"]) assert.equal(k(t), "TOP", t);
  for (const t of ["void", "null", "undefined"]) assert.equal(k(t), "", t);
  assert.equal(k("?number"), "number");
  assert.equal(k("??string"), "string");
  assert.equal(k(""), null);
  assert.equal(k("anything"), null);
});

test("kinds of functions, arrays, objects and unknown names", () => {
  assert.equal(k("Function"), "function");
  assert.equal(k("(a: number) => void"), "function");
  assert.equal(k("(e: {x: number}) => Promise<void>"), "function");
  assert.equal(k("string[]"), "array");
  assert.equal(k("Array<number>"), "array");
  assert.equal(k("$ReadOnlyArray<string>"), "array");
  assert.equal(k("ReadonlyArray <string>"), "array");
  assert.equal(k("{x: number}"), "object");
  assert.equal(k("{f: () => void}"), "object");
  assert.equal(k("Object"), "object");
  assert.equal(k("$ReadOnly<{|a: string|}>"), "object");
  assert.equal(k("Promise<string>"), "object");
  assert.equal(k("Error"), "object");
  assert.equal(k("Props"), null);
  assert.equal(k("Objection"), null);
  assert.equal(k("Arrayish<number>"), null);
});

test("unions, parentheses and nested separators", () => {
  assert.equal(k("number | string"), "number,string");
  assert.equal(k("(number | null)"), "number");
  assert.equal(k("(a) => (b | c)"), "function");
  assert.equal(k("(number) | (string)"), "number,string");
  assert.equal(k("Array<number | string> | boolean"), "array,boolean");
  assert.equal(k("{a: number | string}"), "object");
  assert.equal(k("number | Props"), null);
  assert.equal(k("?(number | string)"), "number,string");
  assert.equal(k("| 'a' | 'b'"), "string"); // Flow's leading-bar multi-line union
  assert.equal(k("(numberx"), null); // unbalanced garbage stays unmeasurable
});

test("judge: supertype ok, overlap narrow, disjoint wrong, unknowable unmeasurable", () => {
  assert.equal(judge("number", "number").verdict, "ok");
  assert.equal(judge("number | string", "string").verdict, "ok");
  assert.equal(judge("any", "string").verdict, "ok");
  assert.equal(judge("any", "Props").verdict, "unmeasurable");
  assert.equal(judge("string", "mixed").verdict, "narrow");
  assert.equal(judge("string", "number | string").verdict, "narrow");
  assert.equal(judge("string", "number").verdict, "wrong");
  assert.equal(judge("Function", "{x: number}").verdict, "wrong");
  assert.equal(judge("string", "Props").verdict, "unmeasurable");
  assert.equal(judge("Props", "string").verdict, "unmeasurable");
  assert.equal(judge("string", "void").verdict, "unmeasurable");
  assert.equal(judge("null", "string").verdict, "unmeasurable");
  assert.equal(judge("?number", "number").verdict, "ok");
});
