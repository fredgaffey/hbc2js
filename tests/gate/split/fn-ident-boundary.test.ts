// huntp-1214: `scanFnIdentifiers` read any `_fn<digits>` substring as a
// reference to that emitted function, so a source identifier that merely
// contains one -- a function fn-naming renamed to `my_fn3`, a property
// `o.get_fn12`, a global `_fn0x` read through the global object -- pulled
// function 3 / 12 into an unrelated split module file (and `_fn<global>`
// reported a spurious global-function pull). Only a whole `_fnN` token, or a
// per-creation copy `_fnN__cM`, names an emitted function.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scanFnIdentifiers } from "../../../src/split/index.ts";

const refs = (text: string): number[] => [...new Set(scanFnIdentifiers(text).referenced)].sort((a, b) => a - b);

void test("split: an identifier that only contains `_fnN` is not a reference", () => {
  const text = [
    "function my_fn3(a1) { return a1; }",
    "var x = o.get_fn12 + r2._fn0x + $_fn44 + _fn5_extra + a_fn6;",
    "return my_fn3(x);",
  ].join("\n");
  assert.deepEqual(refs(text), []);
  assert.deepEqual(scanFnIdentifiers(text).declared, []);
});

void test("split: whole `_fnN` tokens and `_fnN__cM` copies are still references", () => {
  const text = "function _fn6() { return _fn7(1) + _fn8__c1 + (0, _fn9)[_fn10.x]; }\n";
  assert.deepEqual(refs(text), [6, 7, 8, 9, 10]);
  assert.deepEqual(scanFnIdentifiers(text).declared, [6]);
});
