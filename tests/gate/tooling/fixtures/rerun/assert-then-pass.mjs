// T-rerun-4 fixture (anti-laundering): an assertion that would pass on a second run. Never rerun.
import { test } from "node:test";
import assert from "node:assert/strict";
test("flaky assertion mentioning timeout", () => { assert.equal(process.env.HBC2JS_RERUN === "1" ? 1 : 2, 1, "timeout perf budget"); });
