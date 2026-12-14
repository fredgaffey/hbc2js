// Landing plan boothost BH4: the engine port (src/harness/boot-host/engine.ts).
// The Hermes VM is the only production adapter and the only one that yields a
// verdict; tests/support/node-vm-engine.ts is a test stand-in that runs the
// prelude in Node `vm` to prove HOST logic (what a fact makes a bundle see).
// This file pins (1) the Node adapter's contract (the Hermes CLI global
// surface it emulates: print, no Intl / TextEncoder, a macrotask drain, the
// one-retry kill policy seen through bootTrace), (2) that no production
// module imports it (D12a-style source check), and (3) one Hermes-vs-Node pin
// per host-fact kind: the Node run's `see` lines equal pin (c)'s recorded
// Hermes lines (tests/golden/stubhost/trace-pins.json, "planned,B1").
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { bootTrace, compareBootTraces } from "../../../src/harness/boot-equiv.ts";
import { planHost } from "../../../src/harness/boot-host/index.ts";
import { nodeVmEngine } from "../../support/node-vm-engine.ts";
import { OVERRIDE, PROBE } from "../../support/stub-host-probe.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;

test("node-vm engine: print reaches the trace, Intl and TextEncoder are absent, macrotasks drain", () => {
  const e = nodeVmEngine();
  const p = e.load(`print(typeof Intl, typeof TextEncoder, typeof print); setTimeout(function () { print("late"); }, 5); Promise.resolve().then(function () { print("micro"); });`, 1000);
  assert.equal(p.ok, true);
  if (!p.ok) return;
  const r = p.run(1000);
  p.dispose();
  assert.equal(r.ok, true);
  assert.equal(r.timedOut, false);
  assert.deepEqual(r.stdout.split("\n").filter((l) => l !== ""), ["undefined undefined function", "micro", "late"]);
});

test("node-vm engine: an uncaught error reports like the Hermes CLI (stderr, status 1); a syntax error refuses to load", () => {
  const e = nodeVmEngine();
  const p = e.load(`print("a"); throw new TypeError("boom");`, 1000);
  assert.equal(p.ok, true);
  if (!p.ok) return;
  const r = p.run(1000);
  assert.equal(r.ok, false);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "a\n");
  assert.match(r.stderr, /Uncaught TypeError: boom/);
  const bad = e.load("var = ;", 1000);
  assert.equal(bad.ok, false);
});

test("node-vm engine: a runaway script times out", () => {
  const p = nodeVmEngine().load("for (;;) {}", 1000);
  assert.equal(p.ok, true);
  if (!p.ok) return;
  const r = p.run(50);
  assert.equal(r.timedOut, true);
});

test("bootTrace on the node-vm engine: the prelude runs, reaches the end, and killFirst exercises the one retry", () => {
  const ok = bootTrace("var x = 1;", { engine: nodeVmEngine() });
  assert.equal(ok.ran, true, ok.why ?? "");
  assert.equal(ok.reachedEnd, true);
  assert.equal(ok.retried, false);
  assert.equal(ok.vm?.path, "node-vm");
  const ke = nodeVmEngine({ killFirst: 1 });
  const k = bootTrace("var x = 1;", { engine: ke, timeoutMs: 1000 });
  assert.deepEqual(ke.timeouts, [1000, 3000], "the one retry runs at 3x the clock");
  assert.equal(ke.disposed, 1, "the loaded program is disposed once");
  assert.equal(k.retried, true);
  assert.equal(k.incomplete, null);
  assert.equal(k.reachedEnd, true);
  const k2 = bootTrace("var x = 1;", { engine: nodeVmEngine({ killFirst: 2 }) });
  assert.equal(k2.retried, true);
  assert.match(k2.incomplete ?? "", /killed by SIGKILL.*also on the one retry/);
  assert.equal(compareBootTraces(ok, k2).verdict, "INCONCLUSIVE");
});

test("bootTrace on an engine: a load refusal is ran:false with the engine's reason; a parser without #private gets the bundle lowered", () => {
  const bad = bootTrace("var = ;", { engine: nodeVmEngine() });
  assert.equal(bad.ran, false);
  assert.match(bad.why ?? "", /node-vm could not parse/);
  const priv = "class A { #a = 1; get() { return this.#a; } } new A().get();";
  const low = bootTrace(priv, { engine: nodeVmEngine({ parsesPrivate: false }) });
  assert.ok(low.lowered === true || /node-vm cannot parse class private members/.test(low.why ?? ""), `lowered ${String(low.lowered)}: ${low.why ?? ""}`);
  assert.equal(bootTrace(priv, { engine: nodeVmEngine() }).lowered, false);
});

test("no production module imports the Node-vm test engine (a verdict is never reached through Node)", () => {
  const bad: string[] = [];
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      const f = join(d, n);
      if (statSync(f).isDirectory()) walk(f);
      else if (/\.ts$/.test(n) && /(?:from|import)\s*\(?\s*["'][^"']*(?:node-vm-engine|tests\/support)/.test(readFileSync(f, "utf8"))) bad.push(f);
    }
  };
  walk(join(ROOT, "src"));
  assert.deepEqual(bad, []);
});

// One Hermes-vs-Node pin per host-fact kind: the probe's `see` keys grouped by
// the fact that serves them. The Hermes side is pin (c)'s recorded golden.
const KINDS: Record<string, RegExp> = {
  "module constants": /^module\./,
  "sync": /^sync=/,
  "promise": /^promise=/,
  "startup stub": /^startup\.jsi/,
  "startup json": /^startup\.value=/,
  "installer": /^(turbo\.|expo|nitro|install\.)/,
};

const hermesSeen = (JSON.parse(readFileSync(join(ROOT, "tests/golden/stubhost/trace-pins.json"), "utf8")) as Record<string, { seen: string[] }>)["planned,B1"]!.seen;
const nodeRun = bootTrace(PROBE, { seed: 0, host: planHost(PROBE, OVERRIDE), engine: nodeVmEngine() });
const nodeSeen = (nodeRun.bootError?.message ?? "").split("\n");

for (const [kind, re] of Object.entries(KINDS)) {
  test(`Hermes-vs-Node pin, ${kind}: the Node-vm engine sees what pin (c) recorded under Hermes`, () => {
    const h = hermesSeen.filter((l) => re.test(l));
    assert.ok(h.length > 0, `pin (c) has no ${kind} line`);
    assert.deepEqual(nodeSeen.filter((l) => re.test(l)), h);
  });
}
