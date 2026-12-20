// T-rerun-8 fixture: the preload kills a sleeping child at its injected default; the test swallows
// that and then fails on a missing file (ENOENT), as the export pipeline did on 14 Dec.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
test("swallowed child timeout", () => {
  if (process.env.HBC2JS_RERUN !== "1") { try { spawnSync("sleep", ["5"]); } catch { /* swallowed */ } readFileSync("/nonexistent/hbc2js-rerun-fixture"); }
});
