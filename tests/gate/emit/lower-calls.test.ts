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

// A discarded `new F()` (tests/gate/emit/new-dead-result.test.ts): no
// SelectObject, the CreateThis written straight into the this-slot (argBase:
// r2 at v99, r3 at v84 for frameSize 10) folds into the Construct.
const unpaired = (r: { diagnostics: readonly { code: string }[] }): number => r.diagnostics.filter((d) => d.code === "W_UNPAIRED_NEW").length;
test("lower: a discarded new's CreateThisForNew in the this-slot folds into its Construct", () => {
  const r = lowerAsm({ version: 99, frameSize: 10, asm: ["CreateThisForNew r2, r0, 0", "Construct r3, r0, 1"] });
  assert.equal(r.js, "r3 = Reflect.construct(r0, []);");
  assert.equal(unpaired(r), 0);
});
test("lower: a discarded new's v84 CreateThis folds with its own prototype read", () => {
  const r = lowerAsm({ version: 84, frameSize: 10, asm: ['GetByIdShort r4, r0, 1, s:"prototype"', "CreateThis r3, r4, r0", "Construct r4, r0, 1"] });
  assert.equal(r.js, "r4 = Reflect.construct(r0, []);");
  assert.equal(unpaired(r), 0);
});
for (const [why, asm] of [
  ["it is not written into the this-slot", ["CreateThisForNew r5, r0, 0", "Construct r3, r0, 1"]],
  ["it allocates for a different callee", ["CreateThisForNew r2, r1, 0", "Construct r3, r0, 1"]],
  ["another construct sits between them", ["CreateThisForNew r2, r0, 0", "Construct r4, r1, 1", "Construct r3, r0, 1"]],
  ["the callee register is rewritten between them", ["CreateThisForNew r2, r0, 0", "Mov r0, r1", "Construct r3, r0, 1"]],
  ["the allocation is read between them", ["CreateThisForNew r2, r0, 0", "Mov r5, r2", "Construct r3, r0, 1"]],
] as const) {
  test(`lower: a discarded new's CreateThis is NOT folded when ${why}`, () => {
    const r = lowerAsm({ version: 99, frameSize: 10, asm: [...asm] });
    assert.ok(unpaired(r) >= 1, r.js);
  });
}
test("lower: a CreateThisForSuper in the this-slot is never folded as a discarded new (it is the derived ctor's own undefined this)", () => {
  const r = lowerAsm({ version: 99, frameSize: 10, asm: ["CreateThisForSuper r2, r0, 0, 0", "Construct r3, r0, 1"] });
  assert.equal(r.js, "r2 = undefined;\nr3 = Reflect.construct(r0, []);");
});
