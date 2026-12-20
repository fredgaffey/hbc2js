// 0.1.3 clean-npm benchmark follow-ups (fu013): `help <command>` works for
// subcommands, `export` hints how to make a tree boot-provable, and the
// setup-vm v98 note no longer contradicts itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const CLI = join(repoRoot(), "src", "cli.ts");
// The dispatch if-chain lives in src/cli/index.ts since the CLI split (src/cli.ts is the entry shim).
const DISPATCH = join(repoRoot(), "src", "cli", "index.ts");
const FIXTURE_HBC = join(repoRoot(), "tests", "fixtures", "constructs", "04-for-loop-basic", "v96.hbc");

function run(args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
}

test("fu013: `help export` prints the export usage, same as `export --help`", () => {
  const h = run(["help", "export"]);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /usage: hbc2js export <bundle\.hbc> --out <dir>/);
  assert.equal(h.stdout, run(["export", "--help"]).stdout);
});

test("fu013: `help <command>` works for the other subcommands; a truly unknown topic still fails", () => {
  for (const cmd of ["setup-vm", "equiv", "decompile"]) {
    const h = run(["help", cmd]);
    assert.equal(h.status, 0, `${cmd}: ${h.stderr}`);
    assert.ok(h.stdout.length > 50, cmd);
  }
  const bad = run(["help", "no-such-thing"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown topic "no-such-thing"/);
});

test("fu013: a default export prints the boot-provable hint; --instrument=modules does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-fu013-export-"));
  try {
    const a = run(["export", FIXTURE_HBC, "--out", join(dir, "a")]);
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /not boot-provable.*--instrument=modules.*equiv --boot/);
    assert.equal(a.stdout.trim().split("\n").filter((l) => /boot-provable/.test(l)).length, 1);
    const b = run(["export", FIXTURE_HBC, "--out", join(dir, "b"), "--instrument=modules"]);
    assert.equal(b.status, 0, b.stderr);
    assert.doesNotMatch(b.stdout, /boot-provable/);
    const j = run(["export", FIXTURE_HBC, "--out", join(dir, "c"), "--json"]);
    assert.doesNotMatch(j.stdout, /boot-provable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fu013: setup-vm 98 note is consistent: states the v96 source-mode route without claiming boot 'still works' with no VM", () => {
  const xdg = mkdtempSync(join(tmpdir(), "hbc2js-fu013-vm-"));
  try {
    const d = join(xdg, "hbc2js", "hermesc", "v98");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "hermesc"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(d, "hermesc"), 0o755);
    const r = run(["setup-vm", "98"], { ...process.env, XDG_CACHE_HOME: xdg });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /hermesc \(compiler\) is installed for v98/);
    assert.match(r.stderr, /no prebuilt Hermes VM/);
    assert.match(r.stderr, /equiv --boot needs a VM: run 'hbc2js setup-vm 96'/);
    assert.doesNotMatch(r.stderr, /still works/);
  } finally {
    rmSync(xdg, { recursive: true, force: true });
  }
});

test("helpfix-1214: `help <cmd>` exits 0 and equals `<cmd> --help` for EVERY dispatchable command", () => {
  const src = readFileSync(DISPATCH, "utf8");
  const cmds = [...new Set([...src.matchAll(/argv\[0\] === "([a-z][a-z0-9-]*)"/g)].map((m) => m[1] as string))].filter((c) => c !== "help");
  assert.ok(cmds.length >= 25, `found only ${cmds.length} dispatchable commands`);
  for (const cmd of cmds) {
    const h = run(["help", cmd]);
    assert.equal(h.status, 0, `help ${cmd}: ${h.stderr}`);
    const d = run([cmd, "--help"]);
    assert.equal(h.stdout, d.stdout, `help ${cmd} differs from ${cmd} --help`);
  }
});

test("helpfix-1214: `--help` and `-h` exit 0 with usage for EVERY dispatchable command", () => {
  const src = readFileSync(DISPATCH, "utf8");
  const cmds = [...new Set([...src.matchAll(/argv\[0\] === "([a-z][a-z0-9-]*)"/g)].map((m) => m[1] as string))].filter((c) => c !== "help");
  assert.ok(cmds.length >= 25, `found only ${cmds.length} dispatchable commands`);
  for (const cmd of cmds) {
    for (const flag of ["--help", "-h"]) {
      const r = run([cmd, flag]);
      assert.equal(r.status, 0, `${cmd} ${flag}: ${r.stderr}`);
      assert.ok(r.stdout.length > 20, `${cmd} ${flag} printed nothing`);
    }
  }
});
