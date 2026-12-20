// bootflake-1213: the boot-equivalence tests flaked on a loaded host. A Hermes
// VM run that is killed (timeout, signal) leaves a truncated trace, and the
// boot path compared that partial trace as if it were complete: a side killed
// after its `end` record read as DIVERGENT ("equal prefixes but different
// lengths and neither hit a budget"). A killed/timed-out VM run is an
// environmental failure: retried once at 3x the clock (T2's unstable-VM
// policy, docs/EQUIVALENCE.md section 2.5), then INCONCLUSIVE, never DIVERGENT.
//
// No real VM needed: `vm` points at a stub script that prints boot-trace
// lines the way the prelude does, then exits, sleeps past the timeout, or
// SIGKILLs itself mid-output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRACE_VERDICT } from "../../../src/harness/compare.ts";
import { bootTrace, compareBootTraces } from "../../../src/harness/boot-equiv.ts";

const P = "@@HBCBOOT@@";
const OUT = (s: string): string => `${P}${JSON.stringify({ k: "out", ch: "log", s, a: [s] })}`;
const END = `${P}${JSON.stringify({ k: "end" })}`;
/** The complete run: two records, end, then a post-end (B2 drain) record. */
const FULL = [OUT("boot"), END, OUT("after-end")];

function withStubs(fn: (dir: string, stub: (name: string, body: string, raw?: boolean) => string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-bootflake-"));
  try {
    fn(dir, (name, body, raw = false) => {
      const p = join(dir, name);
      writeFileSync(p, `#!/bin/sh\n${raw ? "" : IGNORE_X}${body}\n`);
      chmodSync(p, 0o755);
      return p;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** det-d2: a stub answers a `-X*` capability probe with failure, so a probe
 *  never counts as one of its runs (the flaky stub keeps state across runs). */
const IGNORE_X = 'case "$1" in -X*) exit 1;; esac\n';

const printAll = (lines: readonly string[]): string => lines.map((l) => `printf '%s\\n' '${l}'`).join("\n");

test("bootflake-1213: a VM run killed by the timeout after `end` is INCONCLUSIVE (environment), never DIVERGENT", () => {
  withStubs((_dir, stub) => {
    const full = stub("full.sh", printAll(FULL));
    const slow = stub("slow.sh", `${printAll(FULL.slice(0, 2))}\nexec sleep 30`);
    const a = bootTrace("", { vm: full, timeoutMs: 15000, microtasks: "fifo" });
    const b = bootTrace("", { vm: slow, timeoutMs: 200, microtasks: "fifo" });
    assert.equal(a.reachedEnd, true);
    const cmp = compareBootTraces(a, b);
    assert.notEqual(cmp.verdict, TRACE_VERDICT.DIVERGENT, cmp.why);
    assert.equal(cmp.verdict, TRACE_VERDICT.INCONCLUSIVE);
    assert.match(cmp.why, /environment/);
    assert.match(b.incomplete ?? "", /timed out/);
    assert.equal(b.retried, true, "a timed-out run is retried once (T2 policy)");
  });
});

test("bootflake-1213: a VM run killed by a signal mid-output is INCONCLUSIVE (environment), never DIVERGENT", () => {
  withStubs((_dir, stub) => {
    const full = stub("full.sh", printAll(FULL));
    const killed = stub("killed.sh", `${printAll(FULL.slice(0, 2))}\nkill -9 $$`);
    const a = bootTrace("", { vm: full, timeoutMs: 15000, microtasks: "fifo" });
    const b = bootTrace("", { vm: killed, timeoutMs: 15000, microtasks: "fifo" });
    const cmp = compareBootTraces(a, b);
    assert.equal(cmp.verdict, TRACE_VERDICT.INCONCLUSIVE, cmp.why);
    assert.match(cmp.why, /environment/);
    assert.match(b.incomplete ?? "", /SIGKILL/);
  });
});

test("bootflake-1213: a run that times out once and completes on the retry is compared as complete", () => {
  withStubs((dir, stub) => {
    const full = stub("full.sh", printAll(FULL));
    const marker = join(dir, "first-run-done");
    const flaky = stub("flaky.sh", `if [ ! -e '${marker}' ]; then : > '${marker}'; ${printAll(FULL.slice(0, 1))}; exec sleep 30; fi\n${printAll(FULL)}`);
    const a = bootTrace("", { vm: full, timeoutMs: 15000, microtasks: "fifo" });
    const b = bootTrace("", { vm: flaky, timeoutMs: 3000, microtasks: "fifo" });
    assert.ok(existsSync(marker));
    assert.equal(b.retried, true);
    assert.equal(b.incomplete, null);
    const cmp = compareBootTraces(a, b);
    assert.equal(cmp.verdict, TRACE_VERDICT.EQUIVALENT, cmp.why);
  });
});

// bootprefix-1213: a killed run can only lose records at its END, so a
// mismatch inside the common prefix is a sound DIVERGENT; only a clean prefix
// with a killed side stays INCONCLUSIVE (environment).
test("bootprefix-1213: a killed run whose early records already differ is DIVERGENT (and says a side was killed)", () => {
  withStubs((_dir, stub) => {
    const full = stub("full.sh", printAll(FULL));
    const killed = stub("killed.sh", `${printAll([OUT("DIFFERENT")])}\nkill -9 $$`);
    const a = bootTrace("", { vm: full, timeoutMs: 15000, microtasks: "fifo" });
    const b = bootTrace("", { vm: killed, timeoutMs: 15000, microtasks: "fifo" });
    assert.match(b.incomplete ?? "", /SIGKILL/);
    const cmp = compareBootTraces(a, b);
    assert.equal(cmp.verdict, TRACE_VERDICT.DIVERGENT, cmp.why);
    assert.match(cmp.why, /killed/);
  });
});

test("bootprefix-1213: a killed run with a matching prefix stays INCONCLUSIVE (environment)", () => {
  withStubs((_dir, stub) => {
    const full = stub("full.sh", printAll(FULL));
    const killed = stub("killed.sh", `${printAll([OUT("boot")])}\nkill -9 $$`);
    const a = bootTrace("", { vm: full, timeoutMs: 15000, microtasks: "fifo" });
    const b = bootTrace("", { vm: killed, timeoutMs: 15000, microtasks: "fifo" });
    const cmp = compareBootTraces(a, b);
    assert.equal(cmp.verdict, TRACE_VERDICT.INCONCLUSIVE, cmp.why);
    assert.match(cmp.why, /environment/);
  });
});

// det-d2: hermesEngine probes `-Xmicrotask-queue` once per VM path, which
// would consume a stateful stub's first run (the flaky stub above). A
// `microtasks` override skips the probe and fixes the engine's job-queue mode
// (and its VM flags); stubs here also ignore `-X*` invocations.
test("det-d2: bootTrace({ microtasks }) skips the -Xmicrotask-queue probe and passes the override's flags", () => {
  withStubs((dir, stub) => {
    const log = join(dir, "argv.log");
    const logging = stub("logging.sh", `echo "$@" >> '${log}'\n${printAll(FULL)}`, true);
    bootTrace("", { vm: logging, timeoutMs: 15000, microtasks: "fifo" });
    const fifo = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(fifo.length, 1, `one invocation, no probe: ${JSON.stringify(fifo)}`);
    assert.doesNotMatch(fifo[0]!, /-Xmicrotask-queue/);
    rmSync(log);
    const logging2 = stub("logging2.sh", `echo "$@" >> '${log}'\n${printAll(FULL)}`, true);
    bootTrace("", { vm: logging2, timeoutMs: 15000, microtasks: "engine" });
    const eng = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(eng.length, 1, `one invocation, no probe: ${JSON.stringify(eng)}`);
    assert.match(eng[0]!, /^-Xmicrotask-queue /);
  });
});

test("det-d2: without an override the probe runs once per VM path and a VM that rejects the flag boots in fifo mode", () => {
  withStubs((dir, stub) => {
    const log = join(dir, "argv.log");
    const modes = join(dir, "modes.log");
    // The boot's prelude must agree with its flags: fifo (no flag) here.
    const vm = stub("probed.sh", `echo "$@" >> '${log}'\ncase "$1" in -X*) exit 1;; esac\nfor a; do last=$a; done\ngrep -o '__hbcMicrotasks = "[a-z]*"' "$last" >> '${modes}'\n${printAll(FULL)}`, true);
    for (let i = 0; i < 2; i++) assert.equal(bootTrace("", { vm, timeoutMs: 15000 }).reachedEnd, true, "the boot runs without the rejected flag");
    const calls = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(calls.filter((c) => c.includes("-Xmicrotask-queue")).length, 1, `probe once, boots without the flag: ${JSON.stringify(calls)}`);
    assert.equal(calls.length, 3);
    assert.deepEqual(readFileSync(modes, "utf8").trim().split("\n"), ['__hbcMicrotasks = "fifo"', '__hbcMicrotasks = "fifo"']);
  });
});
