// lowerAsm tests for the lower-calls.ts family (new/construct fusion).
// Split out of lower-asm.test.ts so the basename rule of test:affected selects
// this file when src/emit/lower-calls.ts changes (design split-ast-match-lower L4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { lowerAsm } from "../../support/lower-asm.ts";

test("lowerAsm: the new triple fuses through the real planBlock (§7.5), v96 and v99", () => {
  assert.equal(lowerAsm({ version: 96, asm: ["CreateThis r2, r1, r0", "Construct r3, r0, 1", "SelectObject r4, r2, r3"] }).js, "r3 = new r0();\nr4 = r3;");
  assert.equal(lowerAsm({ asm: ["CreateThisForNew r2, r0, 0", "Construct r3, r0, 1", "SelectObject r4, r2, r3"] }).js, "r3 = new r0();\nr4 = r3;");
});
