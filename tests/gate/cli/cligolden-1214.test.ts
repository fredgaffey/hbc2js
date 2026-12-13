// CLI golden capture 2026-12-14: error-message regressions.
// (1) text-mode errors from Hbc2jsError printed the code twice ("E_USAGE: E_USAGE: ...");
// (2) `modules --offset` with no value reported "got undefined".
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const CLI = join(repoRoot(), "src", "cli.ts");

function runCli(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", shell: false });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("modules with no input prints the error code once", () => {
  const r = runCli(["modules"]);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, "hbc2js: E_USAGE: no input file given (try --help)\n");
});

test("decompile with an Hbc2jsError prints the code once (E_IO on a missing file via the machine path stays single)", () => {
  const r = runCli(["modules", "/nonexistent/cligolden-1214.hbc"]);
  assert.doesNotMatch(r.stderr, /(E_[A-Z_]+): \1:/);
  assert.match(r.stderr, /^hbc2js: E_IO: cannot read /);
});

test("modules --offset with no value is a usage error naming the flag", () => {
  const r = runCli(["modules", "x.hbc", "--offset"]);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, "hbc2js: E_USAGE: --offset requires a value (a non-negative integer)\n");
  assert.doesNotMatch(r.stderr, /undefined/);
});

test("modules --limit with no value is a usage error naming the flag", () => {
  const r = runCli(["modules", "x.hbc", "--limit"]);
  assert.equal(r.stderr, "hbc2js: E_USAGE: --limit requires a value (a non-negative integer)\n");
});

test("other fail()-based text errors print the code once", () => {
  // cli.ts fail() is handed Hbc2jsError.message, which already carries the code prefix.
  const r = runCli(["decompile", "/nonexistent/cligolden-1214.hbc"]);
  assert.doesNotMatch(r.stderr, /(E_[A-Z_]+): \1:/);
});
