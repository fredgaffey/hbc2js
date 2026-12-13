// Design reviews boothost-A/B/C (2026-12-13), "latent bugs": three places
// where the boot host's inputs leaked from the environment running hbc2js.
// Pure tests: no Hermes VM, no hermesc.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installGlobalEvidence } from "../../../src/harness/native-manifest.ts";

// Review bug 1: the `direct` loop excluded `name in globalThis` (Node's).
const SNIPPET = [
  `r0 = r1.install();`,
  `r6 = r5.g.__QuickSQLiteProxy;`,
  `r7 = r5.g.BoothostJsiThing;`,
  `r8 = r5.g.WebSocket;`,
  `r9 = r5.g.navigator;`,
  `r10 = r5.g.Promise;`,
  `r11 = r5.g.setTimeout;`,
].join("\n");

test("boothost review: installGlobalEvidence does not depend on Node's globalThis", () => {
  const g = globalThis as Record<string, unknown>;
  const base = installGlobalEvidence(SNIPPET);
  assert.deepEqual(base, ["BoothostJsiThing", "__QuickSQLiteProxy"]);
  const savedWs = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  g.BoothostJsiThing = 1; // a newer Node adding a global
  delete g.WebSocket; // an older Node without it
  try {
    assert.deepEqual(installGlobalEvidence(SNIPPET), base);
  } finally {
    delete g.BoothostJsiThing;
    if (savedWs !== undefined) Object.defineProperty(globalThis, "WebSocket", savedWs);
  }
});

// Review bug 2: `equiv --boot` never set webpack mode for a webpack original.
test("boothost review: equiv --boot options detect a webpack export tree like exportBootProof", async () => {
  const m = (await import("../../../src/harness/boot-equiv.ts")) as Record<string, unknown>;
  const plan = m.equivBootTraceOptions as (a: string, b: string, base: Record<string, unknown>) => { a: Record<string, unknown>; b: Record<string, unknown> };
  assert.equal(typeof plan, "function");
  const root = mkdtempSync(join(tmpdir(), "hbc2js-equiv-plan-"));
  try {
    const exp = join(root, "export");
    mkdirSync(join(exp, "out"), { recursive: true });
    const a = join(root, "orig", "index.android.bundle");
    const b = join(exp, "out", "index.bundle");
    const base = { seed: 3, firstNative: 7 };
    // No EXPORT.json anywhere: Metro behaviour, unchanged.
    let p = plan(a, b, base);
    assert.deepEqual(p.a, { seed: 3, firstNative: 7, lowerFrom: dirname(b) });
    assert.deepEqual(p.b, { seed: 3, firstNative: 7, lowerFrom: dirname(b) });
    writeFileSync(join(exp, "EXPORT.json"), JSON.stringify({ source: { bundleKind: "metro" } }));
    p = plan(a, b, base);
    assert.equal(p.a.webpack, undefined);
    writeFileSync(join(exp, "EXPORT.json"), JSON.stringify({ source: { bundleKind: "webpack" } }));
    p = plan(a, b, base);
    assert.equal(p.a.webpack, true, "the original side probes webpack factory calls");
    assert.equal(p.b.webpack, undefined, "the export side keeps its __d registry");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Review bug 3: buildPrelude read process.env.HBC2JS_BOOT_STACK.
test("boothost review: buildPrelude is a pure function of its arguments", async () => {
  const m = (await import("../../../src/harness/boot-equiv.ts")) as Record<string, unknown>;
  const build = m.buildPrelude as (...args: unknown[]) => string;
  const saved = process.env.HBC2JS_BOOT_STACK;
  try {
    delete process.env.HBC2JS_BOOT_STACK;
    const off = build(0, 1000, true, null, null, false);
    process.env.HBC2JS_BOOT_STACK = "1";
    assert.ok(build(0, 1000, true, null, null, false) === off, "env must not change the prelude text");
    assert.match(off, /var __hbcThrowStack = false;/);
    assert.match(build(0, 1000, true, null, null, false, true), /var __hbcThrowStack = true;/);
  } finally {
    if (saved === undefined) delete process.env.HBC2JS_BOOT_STACK;
    else process.env.HBC2JS_BOOT_STACK = saved;
  }
});
