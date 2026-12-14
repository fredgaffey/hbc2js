// fn-fast-1214 (round-2 findings R8/R9): `decompile --fn N` text mode.
//   1. prints a one-line size estimate (the analysed family vs the bundle);
//   2. `-o file` on an error path says plainly that nothing was written,
//      instead of exiting with the file silently missing;
//   3. scoped runs are lenient about environments (no E_ENV_UNRESOLVED
//      refusal for one unresolvable access).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../support/paths.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
const FIX = join(repoRoot(), "tests", "fixtures", "constructs", "22-nested-closures-counters", "v96.hbc");

function cli(args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", shell: false });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

test("fn-fast: --fn prints the family size line and writes -o", (t) => {
  if (!existsSync(FIX)) return t.skip("fixture not built");
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-fnfast-cli-"));
  try {
    const out = join(dir, "f.js");
    const r = cli(["decompile", FIX, "--fn", "1", "-o", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^hbc2js: fn#1: analysing \d+ of \d+ functions/m);
    assert.match(readFileSync(out, "utf8"), /hbc2js scoped render — function 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fn-fast: an -o run that fails says nothing was written", (t) => {
  if (!existsSync(FIX)) return t.skip("fixture not built");
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-fnfast-cli-"));
  try {
    const out = join(dir, "f.js");
    const r = cli(["decompile", FIX, "--fn", "99999", "-o", out]);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(out), false);
    assert.match(r.stderr, /no output was written to .*f\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
