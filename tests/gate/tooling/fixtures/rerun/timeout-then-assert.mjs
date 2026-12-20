// T-rerun-7 fixture: times out first, then fails an assertion on the rerun.
import { test } from "node:test";
import assert from "node:assert/strict";
test("timeout then assert", { timeout: 500 }, async () => {
  if (process.env.HBC2JS_RERUN !== "1") await new Promise((r) => setTimeout(r, 3000));
  assert.equal(1, 2);
});
