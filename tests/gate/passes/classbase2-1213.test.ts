// classbase2-1213 (spec 24 section 12 wiring): a frame-level `break L0` is
// judged in the enclosing context its own frame needs. A label declared inside
// a NESTED function (fixture 890's `get v() { L0: {...} }`) is not in scope
// for it, so it must not stop `parsesInContextOf` from supplying `L0: {...}`.
// Before the fix, `deriveEnclosingContext` walked into nested bodies, saw `L0`
// "declared", and private-fields' fold of Box's `#v` was refused as "does not
// parse" (the end-to-end check is tests/gate/passes/class-recover-base.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Stmt } from "../../../src/passes/ast.ts";
import { parsesInContextOf } from "../../../src/passes/ast.ts";

test("classbase2-1213: a label inside a nested function does not hide the frame's free break label", () => {
  const nested: Stmt = { k: "func", name: "g", params: [], body: [{ k: "labeled", label: "L0", body: [{ k: "break", label: "L0" }] }] } as Stmt;
  const before: readonly Stmt[] = [nested, { k: "break", label: "L0" }];
  const after: readonly Stmt[] = [{ k: "break", label: "L0" }, nested];
  assert.equal(parsesInContextOf(before, after), true);
});
