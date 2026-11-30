// HBC2JS_PASS_TIMING=1 (src/passes/timing.ts, docs/PERF-TESTS.md "Per-pass
// timing"): the table goes to stderr at exit, and turning it on never
// changes the decompiled output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const cli = join(repoRoot(), "src", "cli.ts");
const hbc = join(repoRoot(), "tests", "fixtures", "constructs", "01-if-else-chain", "v96.hbc");

function run(env: Record<string, string>): { stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cli, "decompile", hbc], { encoding: "utf8", env: { ...process.env, HBC2JS_PASS_TIMING: "", ...env }, timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  return { stdout: r.stdout, stderr: r.stderr };
}

test("HBC2JS_PASS_TIMING=1 prints a per-pass CPU table to stderr and leaves stdout byte-identical", () => {
  const off = run({});
  const on = run({ HBC2JS_PASS_TIMING: "1" });
  assert.equal(on.stdout, off.stdout);
  assert.doesNotMatch(off.stderr, /\[pass-timing/);
  assert.match(on.stderr, /\[pass-timing pid \d+\] passes \d+ ms of \d+ ms thread CPU/);
  // Both drivers report: a stage-A pass (driver.ts) and an AST pass (ast.ts).
  assert.match(on.stderr, /ms\s+\d+ fns\s+if-chain\n/);
  assert.match(on.stderr, /ms\s+\d+ fns\s+expr-rebuild\n/);
});
