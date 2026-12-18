// lowerAsm tests for the lower-values.ts family (constants).
// Split out of lower-asm.test.ts so the basename rule of test:affected selects
// this file when src/emit/lower-values.ts changes (design split-ast-match-lower L4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { lowerAsm } from "../../support/lower-asm.ts";

test("lowerAsm: LoadConstString interns its s: operand", () => {
  assert.equal(lowerAsm({ asm: ['LoadConstString r0, s:"hi"'] }).js, 'r0 = "hi";');
});
