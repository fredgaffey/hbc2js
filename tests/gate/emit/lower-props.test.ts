// lowerAsm tests for the lower-props.ts family (own-property definition).
// Split out of lower-asm.test.ts so the basename rule of test:affected selects
// this file when src/emit/lower-props.ts changes (design split-ast-match-lower L4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { lowerAsm } from "../../support/lower-asm.ts";

test("lowerAsm (8bf15a14): DefineOwnByVal on a fresh object with a static numeric key is a store-shaped own define", () => {
  // findings row 18 (putown-define-1221): unfolded, it prints as the define helper, never a [[Set]].
  const r = lowerAsm({ asm: ["NewObject r0", "LoadConstUInt8 r2, 3", "DefineOwnByVal r0, r1, r2, 1"] });
  assert.equal(r.line(2), "__hbc_defineOwn(r0, r2, r1);");
});

test("lowerAsm (8bf15a14): a dynamic key, and a static \"__proto__\" key, define rather than set", () => {
  assert.match(lowerAsm({ asm: ["NewObject r0", "DefineOwnByVal r0, r1, r2, 1"] }).line(1), /^Object\.defineProperty\(r0, r2, \{value: r1, writable: true/);
  assert.match(lowerAsm({ asm: ["NewObject r0", 'LoadConstString r2, s:"__proto__"', "DefineOwnByVal r0, r1, r2, 1"] }).line(2), /^Object\.defineProperty/);
});

test("lowerAsm: the v96 PutOwnByVal spelling lowers the same (version option)", () => {
  assert.equal(lowerAsm({ version: 96, asm: ["NewObject r0", "LoadConstUInt8 r2, 3", "PutOwnByVal r0, r1, r2, 1"] }).line(2), "__hbc_defineOwn(r0, r2, r1);");
});

test("lowerAsm (13e92cf0, post-merge pin): an accessor half the block never writes is a literal undefined and is left out", () => {
  // In lowerAsm the block is the whole function with no predecessors, so a
  // register nothing writes still holds its initial `undefined`
  // (noDefinedWriterReaches): only the written half reaches the descriptor.
  assert.equal(lowerAsm({ asm: ["NewObject r0", "Mov r2, r5", "DefineOwnGetterSetterByVal r0, r1, r2, r3, 1"] }).line(2), "Object.defineProperty(r0, r1, {get: r2, enumerable: true, configurable: true});");
  // Neither half written: both are left out.
  assert.equal(lowerAsm({ asm: ["NewObject r0", "DefineOwnGetterSetterByVal r0, r1, r2, r3, 1"] }).line(1), "Object.defineProperty(r0, r1, {enumerable: true, configurable: true});");
  // Both halves really written: both stay.
  assert.equal(lowerAsm({ asm: ["NewObject r0", "Mov r2, r5", "Mov r3, r4", "DefineOwnGetterSetterByVal r0, r1, r2, r3, 1"] }).line(3), "Object.defineProperty(r0, r1, {get: r2, set: r3, enumerable: true, configurable: true});");
});
