// linux-fix-1221: the Linux x86-64 `hermes` shipped with hermesc v84 dies with
// SIGSEGV in teardown after EVERY program, a clean `print("ok")` included
// (macOS's does not). Read raw, each of its runs was "killed by SIGSEGV": the
// boot host retried it, appended a `limit killed` record and counted a run
// that threw as having produced a trace. runHermes / runHermesAsync now probe a
// VM once for that teardown crash and settle its SIGSEGV to the exit the
// program had (0, or 1 with an `Uncaught` report); a VM that does not crash on
// the probe keeps its SIGSEGV (a genuine crash stays a crash).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crashesAtExit, runHermes, runHermesAsync } from "../../../src/harness/hermes-vm.ts";

const dir = mkdtempSync(join(tmpdir(), "hbc2js-exitcrash-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

// A stand-in VM: prints `ok` for a print-only program, an `Uncaught` report for
// one that throws, then (teardown) or before printing (crash) dies by SIGSEGV.
function fakeVm(name: string, mode: "teardown" | "crash-on-crash"): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh
f="$1"; [ "$1" = "-b" ] && f="$2"; [ "$1" = "-w" ] && f="$2"
s=$(cat "$f")
${mode === "crash-on-crash" ? `case "$s" in *crash*) echo partial; kill -SEGV $$ ;; esac` : ""}
case "$s" in
  *throw*) echo before; echo "Uncaught TypeError: x" >&2; ${mode === "teardown" ? "kill -SEGV $$" : "exit 1"} ;;
  *) echo ok; ${mode === "teardown" ? "kill -SEGV $$" : "exit 0"} ;;
esac
`);
  chmodSync(p, 0o755);
  return p;
}
function prog(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
}
const TEARDOWN = fakeVm("teardown-vm", "teardown");
const GENUINE = fakeVm("genuine-vm", "crash-on-crash");
const CLEAN = prog("clean.js", 'print("hi");\n');
const THROWS = prog("throws.js", 'throw new TypeError("x");\n');
const CRASH = prog("crash.js", "crash();\n");

test("exit crash: a VM that segfaults after a clean probe program is detected once; one that exits cleanly is not", { skip: process.platform === "win32" }, () => {
  assert.equal(crashesAtExit(TEARDOWN), true);
  assert.equal(crashesAtExit(GENUINE), false);
});

test("exit crash: runHermes settles a teardown SIGSEGV to the program's exit (0 clean, 1 uncaught)", { skip: process.platform === "win32" }, () => {
  const a = runHermes(TEARDOWN, CLEAN);
  assert.deepEqual({ ok: a.ok, signal: a.signal ?? null, status: a.status ?? 0, stdout: a.stdout, lines: a.lines }, { ok: true, signal: null, status: 0, stdout: "ok\n", lines: ["ok"] });
  const b = runHermes(TEARDOWN, THROWS);
  assert.deepEqual({ ok: b.ok, signal: b.signal ?? null, status: b.status, stdout: b.stdout }, { ok: false, signal: null, status: 1, stdout: "before\n" });
  assert.match(b.stderr, /^Uncaught TypeError: x/);
  // The memory-capped path (/bin/sh + ulimit + exec) settles the same way.
  const c = runHermes(TEARDOWN, CLEAN, { memoryLimitMb: 4096 });
  assert.equal(c.ok, true);
  assert.equal(c.signal ?? null, null);
});

test("exit crash: a genuine crash keeps its SIGSEGV (VM that does not crash on the probe)", { skip: process.platform === "win32" }, async () => {
  const r = runHermes(GENUINE, CRASH);
  assert.equal(r.ok, false);
  assert.equal(r.signal, "SIGSEGV");
  assert.equal(runHermes(GENUINE, CLEAN).ok, true);
  const ra = await runHermesAsync(GENUINE, CRASH);
  assert.equal(ra.ok, false);
});

test("exit crash: runHermesAsync settles a teardown SIGSEGV the same way", { skip: process.platform === "win32" }, async () => {
  const a = await runHermesAsync(TEARDOWN, CLEAN);
  assert.deepEqual({ ok: a.ok, stdout: a.stdout }, { ok: true, stdout: "ok\n" });
  const b = await runHermesAsync(TEARDOWN, THROWS);
  assert.deepEqual({ ok: b.ok, status: b.status, signal: b.signal ?? null }, { ok: false, status: 1, signal: null });
});
