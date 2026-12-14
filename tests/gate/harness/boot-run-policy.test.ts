// Landing plan boothost BH5: the host's run policy is explicit data
// (`RunPolicy`, boot-host/engine.ts) applied by one function
// (`runUnderPolicy`), and `bootTrace` is a shim: resolve the engine (the
// Hermes VM unless one is injected) and hand over to `bootWith`. The default
// policy is bootflake-1213's: one retry at 3x the clock on a kill. Also pins
// that `hbc2js equiv --boot` derives its host through `planHost` (no
// NativeManifest round trip) and reports a bad override as a usage error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootTrace, bootWith } from "../../../src/harness/boot-equiv.ts";
import { BOOT_RUN_POLICY, runUnderPolicy, type RunPolicy } from "../../../src/harness/boot-host/engine.ts";
import type { HermesRunResult } from "../../../src/harness/hermes-vm.ts";
import { nodeVmEngine } from "../../support/node-vm-engine.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;

function fake(kills: readonly ("timeout" | "signal" | "ok")[]): { run(t: number): HermesRunResult; clocks: number[] } {
  const clocks: number[] = [];
  return {
    clocks,
    run(t) {
      const k = kills[clocks.length] ?? "ok";
      clocks.push(t);
      return { ok: k === "ok", timedOut: k === "timeout", lines: [], raw: "", status: k === "ok" ? 0 : null, signal: k === "signal" ? "SIGKILL" : null, stdout: `run ${clocks.length}`, stderr: "" };
    },
  };
}

test("run policy: the default is one retry at 3x the clock (bootflake-1213)", () => {
  assert.deepEqual(BOOT_RUN_POLICY, { retries: 1, clockFactor: 3 });
  assert.ok(Object.isFrozen(BOOT_RUN_POLICY));
});

test("runUnderPolicy: a clean first run is the result; no retry, the base clock", () => {
  const p = fake(["ok"]);
  const r = runUnderPolicy(p, 100, BOOT_RUN_POLICY);
  assert.deepEqual(p.clocks, [100]);
  assert.deepEqual({ retried: r.retried, timeoutMs: r.timeoutMs, incomplete: r.incomplete, out: r.raw.stdout }, { retried: false, timeoutMs: 100, incomplete: null, out: "run 1" });
});

test("runUnderPolicy: a kill retries at clockFactor^i; the run that finishes is the result", () => {
  const p = fake(["signal", "timeout", "ok"]);
  const r = runUnderPolicy(p, 100, { retries: 2, clockFactor: 2 });
  assert.deepEqual(p.clocks, [100, 200, 400]);
  assert.deepEqual({ retried: r.retried, timeoutMs: r.timeoutMs, incomplete: r.incomplete, out: r.raw.stdout }, { retried: true, timeoutMs: 400, incomplete: null, out: "run 3" });
});

test("runUnderPolicy: still killed after every retry is incomplete, worded as before for the default policy", () => {
  const d = runUnderPolicy(fake(["timeout", "timeout"]), 100, BOOT_RUN_POLICY);
  assert.equal(d.incomplete, "the Hermes VM run timed out after 300 ms (HBC2JS_BOOT_TIMEOUT_MS) and its output is truncated (also on the one retry at 3x the clock)");
  const s = runUnderPolicy(fake(["signal", "signal", "signal"]), 100, { retries: 2, clockFactor: 3 });
  assert.equal(s.incomplete, "the Hermes VM run was killed by SIGKILL and its output is truncated (also on all 2 retries, the last at 9x the clock)");
  const z = fake(["signal", "ok"]);
  const n = runUnderPolicy(z, 100, { retries: 0, clockFactor: 3 });
  assert.deepEqual(z.clocks, [100], "retries: 0 never re-runs");
  assert.equal(n.retried, false);
  assert.equal(n.incomplete, "the Hermes VM run was killed by SIGKILL and its output is truncated");
});

test("runUnderPolicy: a policy that is not a non-negative integer count with factor >= 1 is refused", () => {
  for (const bad of [{ retries: -1, clockFactor: 3 }, { retries: 1.5, clockFactor: 3 }, { retries: 1, clockFactor: 0.5 }] as RunPolicy[]) {
    assert.throws(() => runUnderPolicy(fake([]), 100, bad), /run policy/);
  }
});

test("bootTrace takes the policy as an option; the engine sees its clocks", () => {
  const e0 = nodeVmEngine({ killFirst: 1 });
  const t0 = bootTrace("var x = 1;", { engine: e0, timeoutMs: 1000, policy: { retries: 0, clockFactor: 3 } });
  assert.deepEqual(e0.timeouts, [1000]);
  assert.equal(t0.retried, false);
  assert.match(t0.incomplete ?? "", /killed by SIGKILL/);
  assert.equal(t0.reachedEnd, false);
  assert.deepEqual(t0.trace.records.at(-1), { k: "limit", why: "killed" }, "a kill (not a timeout) appends limit:killed");
  const e2 = nodeVmEngine({ killFirst: 2 });
  const t2 = bootTrace("var x = 1;", { engine: e2, timeoutMs: 1000, policy: { retries: 2, clockFactor: 2 } });
  assert.deepEqual(e2.timeouts, [1000, 2000, 4000]);
  assert.equal(t2.retried, true);
  assert.equal(t2.incomplete, null);
  assert.equal(t2.reachedEnd, true);
});

test("bootTrace is a shim over bootWith(engine, source, options)", () => {
  const src = `__HBC_BOOT_PROBE__("enter", 0); nativeModuleProxy.Foo.bar(1); __HBC_BOOT_PROBE__("exit", 0, {});`;
  const a = bootTrace(src, { engine: nodeVmEngine(), seed: 7 });
  const b = bootWith(nodeVmEngine(), src, { seed: 7 });
  assert.deepEqual(b.trace, a.trace);
  assert.deepEqual({ ...b, raw: null }, { ...a, raw: null });
  assert.ok(a.trace.records.length > 2);
});

test("equiv --boot derives the host with planHost (no NativeManifest round trip) and reports a bad override as a usage error", () => {
  const cli = readFileSync(join(ROOT, "src/cli.ts"), "utf8");
  assert.doesNotMatch(cli, /deriveNativeManifest/);
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-bh5-"));
  try {
    writeFileSync(join(dir, "a.js"), "var x = 1;\n");
    writeFileSync(join(dir, "b.js"), "var x = 1;\n");
    writeFileSync(join(dir, "boot-native.json"), JSON.stringify({ schema: "bogus/9" }));
    const r = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "equiv", "--boot", "--json", join(dir, "a.js"), join(dir, "b.js")], { encoding: "utf8" });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /hbc2js equiv --boot: .*boot-native\.json: unknown boot-native override schema "bogus\/9"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("equiv --boot boots both sides under side A's planned host, not the open host (skipped without a VM)", (t) => {
  if (bootTrace("var x = 1;", {}).vm === null) return t.skip("no Hermes VM");
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-bh5-"));
  try {
    // Zork is in no catalog fact: the planned host leaves it absent, the open
    // host (every name present) would hand back a stub.
    const src = `if (nativeModuleProxy.Zork == null) throw new Error("no Zork");\n`;
    writeFileSync(join(dir, "a.js"), src);
    writeFileSync(join(dir, "b.js"), src);
    const r = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "equiv", "--boot", "--json", join(dir, "a.js"), join(dir, "b.js")], { encoding: "utf8" });
    const j = JSON.parse(r.stdout) as { verdict: string; a: { reachedEnd: boolean } };
    assert.equal(j.a.reachedEnd, false, r.stdout);
    assert.equal(j.verdict, "INCONCLUSIVE");
    // The plan is side A's: A names Zork (in a string the catalog reads as
    // evidence), B does not; both sides see Zork present and boot through.
    writeFileSync(join(dir, "a.js"), `var s = 'TurboModuleRegistry.getEnforcing("Zork")';\n${src}`);
    const r2 = spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "equiv", "--boot", "--json", join(dir, "a.js"), join(dir, "b.js")], { encoding: "utf8" });
    const j2 = JSON.parse(r2.stdout) as { a: { reachedEnd: boolean }; b: { reachedEnd: boolean } };
    assert.deepEqual([j2.a.reachedEnd, j2.b.reachedEnd], [true, true], r2.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
