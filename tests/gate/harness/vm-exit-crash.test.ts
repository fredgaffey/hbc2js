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

// --- mutation-check additions (linux-fix-1221) ---
// A scripted VM: the program text picks the behaviour. `segv` modes die by
// SIGSEGV after output; everything is keyed on the program's own text.
function scriptVm(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\nf="$1"; [ "$1" = "-b" ] && f="$2"; [ "$1" = "-w" ] && f="$2"\ns=$(cat "$f")\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}
const SKIP = { skip: process.platform === "win32" };

test("exit crash: the probe result is cached per VM path (a rewritten VM keeps its first verdict)", SKIP, () => {
  const p = scriptVm("cache-vm", 'echo ok; kill -SEGV $$');
  assert.equal(crashesAtExit(p), true);
  scriptVm("cache-vm", 'echo ok; exit 0');
  assert.equal(crashesAtExit(p), true, "second call must come from the cache");
  const q = scriptVm("cache-vm2", 'echo ok; exit 0');
  assert.equal(crashesAtExit(q), false);
  scriptVm("cache-vm2", 'echo ok; kill -SEGV $$');
  assert.equal(crashesAtExit(q), false, "a false verdict is cached too");
});

test("exit crash: a VM that dies at once with no `ok` output, or on a different probe, is not a teardown crasher", SKIP, () => {
  assert.equal(crashesAtExit(scriptVm("segv-now", "kill -SEGV $$")), false);
  assert.equal(crashesAtExit(scriptVm("segv-other", 'echo other; kill -SEGV $$')), false);
  // The probe program is exactly print("ok");
  const exact = scriptVm("probe-exact", `case "$s" in 'print("ok");') echo ok; kill -SEGV $$ ;; *) echo other; exit 0 ;; esac`);
  assert.equal(crashesAtExit(exact), true);
});

const MODAL = `case "$s" in
  'print("ok");') echo ok; kill -SEGV $$ ;;
  *abort*) echo partial; kill -ABRT $$ ;;
  *exit3*) echo three; exit 3 ;;
  *warn*) echo ok; echo "note: careful" >&2; kill -SEGV $$ ;;
  *mention*) echo ok; echo "this is not an Uncaught report" >&2; kill -SEGV $$ ;;
  *late*) echo before; echo "note" >&2; echo "Uncaught Error: late" >&2; kill -SEGV $$ ;;
  *) echo ok; kill -SEGV $$ ;;
esac`;

test("exit crash: only SIGSEGV is settled; other failures of a teardown-crash VM keep their status/signal (sync and async)", SKIP, async () => {
  const vm = scriptVm("modal-vm", MODAL);
  const ab = prog("abort.js", "abort");
  const e3 = prog("exit3.js", "exit3");
  const a = runHermes(vm, ab);
  assert.equal(a.ok, false);
  assert.equal(a.signal, "SIGABRT");
  const b = runHermes(vm, e3);
  assert.deepEqual({ ok: b.ok, status: b.status }, { ok: false, status: 3 });
  const aa = await runHermesAsync(vm, ab);
  assert.equal(aa.ok, false, "SIGABRT must not be settled as a clean exit");
  assert.equal(aa.signal, undefined);
  const ba = await runHermesAsync(vm, e3);
  assert.deepEqual({ ok: ba.ok, status: ba.status }, { ok: false, status: 3 });
});

test("exit crash: settled results carry stdout-only lines/raw; `Uncaught` must start a stderr line", SKIP, async () => {
  const vm = scriptVm("modal-vm2", MODAL);
  for (const r of [runHermes(vm, prog("warn.js", "warn")), await runHermesAsync(vm, prog("warn2.js", "warn"))]) {
    assert.deepEqual({ ok: r.ok, status: r.status ?? 0, lines: r.lines, raw: r.raw, stderr: r.stderr }, { ok: true, status: 0, lines: ["ok"], raw: "ok\n", stderr: "note: careful\n" });
  }
  const m = runHermes(vm, prog("mention.js", "mention"));
  assert.deepEqual({ ok: m.ok, status: m.status }, { ok: true, status: 0 }, "an `Uncaught` mid-line is not a report");
  const l = runHermes(vm, prog("late.js", "late"));
  assert.deepEqual({ ok: l.ok, status: l.status }, { ok: false, status: 1 }, "an Uncaught report after other stderr lines still counts");
  assert.equal(l.raw, "before\nnote\nUncaught Error: late\n");
});

test("exit crash: an async genuine crash keeps the unsettled shape (no signal field)", SKIP, async () => {
  const ra = await runHermesAsync(GENUINE, CRASH);
  assert.equal(ra.ok, false);
  assert.equal("signal" in ra, false);
});
