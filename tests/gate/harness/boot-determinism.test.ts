// Deterministic boot prelude, slices D2-D4 (design impl-deterministic-prelude):
// the boot prelude seeds Math.random (stream 0) and the native random modules
// (stream 2), runs one virtual clock (Date, performance.now, timers) from a
// fixed epoch, spawns the VM with TZ=UTC and -Xmicrotask-queue, and records
// the settings in meta v2. A boot that prints these values twice is
// byte-identical across runs and across Hermes vs the Node-vm engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bootTrace, compareBootTraces, type BootTraceOptions, type BootTraceResult } from "../../../src/harness/boot-equiv.ts";
import { makeStream, DEFAULT_DETERMINISM, parseEpoch } from "../../../src/harness/boot-host/clock.ts";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import { microtaskQueueSupported } from "../../../src/harness/boot-host/engine.ts";
import { nodeVmEngine } from "../../support/node-vm-engine.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EPOCH = DEFAULT_DETERMINISM.epochMs;
const tp = (n: string): string => `globalThis.__turboModuleProxy(${JSON.stringify(n)})`;
// The values a device app reads: Math.random, the clock, a v4 UUID from the
// RNGetRandomValues polyfill's native source, Expo crypto, and the TZ.
const PROBE = `
var rgv = ${tp("RNGetRandomValues")};
var ec = ${tp("ExpoCrypto")};
var u8 = new Uint8Array(4); ec.getRandomValues(u8);
console.log(String(Math.random()), String(Math.random()), String(Date.now()), String(new Date().getTime()), String(performance.now()),
  typeof Date(), String(new Date(5).getTime()), String(new Date(0).getTimezoneOffset()), typeof crypto,
  rgv.getRandomBase64(6), ec.getRandomBase64String(3), Array.prototype.join.call(u8, ","), ec.randomUUID(), String(new Date() instanceof Date), String(new Date().constructor === Date));
`;
// B2: runApplication schedules timers; the clock advances only between them.
const RUN = `
var __m = {};
globalThis.__d = function (f, id) { __m[id] = { f: f, e: undefined }; };
globalThis.__r = function (id) {
  var m = __m[id];
  if (m.e === undefined) { var module = { exports: {} }; m.e = module.exports; m.f(globalThis, __r, null, null, module, module.exports, []); m.e = module.exports; }
  return m.e;
};
__d(function (g, r, i, a, module, exports) {
  exports.registerComponent = function () {};
  exports.runApplication = function () {
    Promise.resolve().then(function () { console.log("p1", String(Date.now() - ${EPOCH})); });
    setTimeout(function () { console.log("T100", String(Date.now() - ${EPOCH}), String(performance.now())); Promise.resolve().then(function () { console.log("T100.p"); }); }, 100);
    setTimeout(function () { console.log("T0"); }, 0);
    setImmediate(function () { console.log("imm"); });
    queueMicrotask(function () { console.log("q"); });
    console.log("sync");
  };
  globalThis.RN$AppRegistry = exports;
}, 0);
__d(function (g, r) { r(0).registerComponent("App", function () { return null; }); }, 1);
__r(1);
`;

function outs(r: BootTraceResult): string[] {
  return r.trace.records.filter((x) => x.k === "out").map((x) => JSON.stringify(x));
}
/** Each console.* line as its decoded string arguments. */
function vals(r: BootTraceResult): string[][] {
  return r.trace.records.filter((x) => x.k === "out").map((x) => (x as unknown as { a: string[] }).a.map((v) => String(JSON.parse(v))));
}
function meta(r: BootTraceResult): Record<string, unknown> | undefined {
  return r.trace.records.find((x) => x.k === "meta") as Record<string, unknown> | undefined;
}
// The engine pin needs a VM with -Xmicrotask-queue (v94+); the default
// boot VM (the first found, v84 here) lacks it and runs "fifo".
const hermes = findAllHermesVms().find((v) => v.hbcVersion >= 96) ?? null;
const boot = (src: string, o: BootTraceOptions): BootTraceResult => bootTrace(src, o);

test("determinism: Math.random, Date, performance, TZ and native random are seeded and virtual (node-vm)", () => {
  const r = boot(PROBE, { engine: nodeVmEngine() });
  assert.equal(r.reachedEnd, true, r.why ?? JSON.stringify(r.trace.records.slice(-3)));
  const o = vals(r);
  assert.equal(o.length, 1);
  const a = o[0]!;
  const s0 = makeStream(0, 0);
  // T01 probe (e) asked "Math.random and Date are not virtualised": now they are.
  assert.equal(a[0], String(s0()));
  assert.equal(a[1], String(s0()));
  assert.equal(a[2], String(EPOCH));
  assert.equal(a[3], String(EPOCH));
  assert.equal(a[4], "0");
  assert.equal(a[5], "string");
  assert.equal(a[6], "5");
  assert.equal(a[7], "0");
  assert.equal(a[8], "undefined", "the prelude never creates globalThis.crypto");
  const s2 = makeStream(0, 2);
  for (let i = 0; i < 4; i++) s2(); // ExpoCrypto.getRandomValues(u8) drew first
  const bytes = Array.from({ length: 6 }, () => Math.floor(s2() * 256));
  assert.equal(a[9], Buffer.from(bytes).toString("base64"));
  assert.equal(a[10]!.length, 4);
  assert.match(a[11]!, /^\d+,\d+,\d+,\d+$/);
  assert.match(a[12]!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(a[13], "true");
  assert.equal(a[14], "true");
  const m = meta(r)!;
  assert.deepEqual({ v: m.v, seed: m.seed, epochMs: m.epochMs, clock: m.clock, creepAfter: m.creepAfter }, { v: 2, seed: 0, epochMs: EPOCH, clock: "virtual/1", creepAfter: 10000 });
});

test("determinism: two runs are byte-identical, seed 7 differs, --epoch moves Date only", () => {
  const a = outs(boot(PROBE, { engine: nodeVmEngine() }));
  const b = outs(boot(PROBE, { engine: nodeVmEngine() }));
  assert.deepEqual(a, b);
  const c = outs(boot(PROBE, { engine: nodeVmEngine(), seed: 7 }));
  assert.notDeepEqual(a, c);
  const ca = vals(boot(PROBE, { engine: nodeVmEngine(), seed: 7 }))[0]!;
  assert.equal(ca[0], String(makeStream(7, 0)()));
  const e = vals(boot(PROBE, { engine: nodeVmEngine(), epochMs: 1000 }))[0]!;
  assert.equal(e[2], "1000");
  assert.equal(e[0], vals(boot(PROBE, { engine: nodeVmEngine() }))[0]![0]);
});

test("determinism: B2 order and the clock advance only between tasks (node-vm)", () => {
  const r = boot(RUN, { engine: nodeVmEngine(), run: { horizonMs: 1000 } });
  const lines = vals(r).map((l) => l.join(" "));
  assert.deepEqual(lines, ["sync", "p1 0", "q", "imm", "T0", "T100 100 100", "T100.p"]);
  const end = r.trace.records.find((x) => x.k === "call" && (x as { fn: string }).fn === "__hbcRunEnd") as { args: unknown[] } | undefined;
  assert.ok(end !== undefined);
});

test("determinism: comparing sides with different settings is INCONCLUSIVE, never DIVERGENT", () => {
  const a = boot(PROBE, { engine: nodeVmEngine() });
  const b = boot(PROBE, { engine: nodeVmEngine(), seed: 7 });
  const c = compareBootTraces(a, b);
  assert.equal(c.verdict, "INCONCLUSIVE");
  assert.match(c.why, /determinism settings differ/);
  assert.deepEqual(a.settings, { seed: 0, epochMs: EPOCH, clock: "virtual/1" });
  assert.equal(compareBootTraces(a, boot(PROBE, { engine: nodeVmEngine() })).verdict, "EQUIVALENT");
});

test("determinism: a busy-wait on Date.now creeps, terminates and records one host.clockCreep", () => {
  const r = boot(`var t = Date.now(); while (Date.now() - t < 50) {} console.log(String(Date.now() - t));`, { engine: nodeVmEngine() });
  assert.equal(r.reachedEnd, true);
  assert.equal(r.trace.records.filter((x) => x.k === "call" && (x as { fn: string }).fn === "host.clockCreep").length, 1);
  assert.deepEqual(vals(r).map((l) => l[0]), ["51"]);
});

test("determinism: Hermes and node-vm print identical values (pin), and Hermes runs twice identically", { skip: hermes === null ? "no Hermes VM" : false }, () => {
  const vm = hermes!.path;
  const h1 = boot(PROBE, { vm });
  const h2 = boot(PROBE, { vm });
  const n = boot(PROBE, { engine: nodeVmEngine() });
  assert.equal(h1.reachedEnd, true, h1.why ?? JSON.stringify(h1.trace.records.slice(-3)));
  assert.deepEqual(outs(h1), outs(h2));
  assert.deepEqual(outs(h1), outs(n));
  assert.equal(meta(h1)!.microtasks, microtaskQueueSupported(h1.vm!.path) ? "engine" : "fifo");
  const r = boot(RUN, { vm, run: { horizonMs: 1000 } });
  assert.deepEqual(vals(r).map((l) => l.join(" ")), ["sync", "p1 0", "q", "imm", "T0", "T100 100 100", "T100.p"]);
  assert.deepEqual(outs(r), outs(boot(RUN, { engine: nodeVmEngine(), run: { horizonMs: 1000 } })));
});

test("determinism: the -Xmicrotask-queue probe (T12): a VM that rejects the flag falls back to fifo; v96+ VMs support it", () => {
  assert.equal(microtaskQueueSupported("/usr/bin/false"), false);
  const seen = findAllHermesVms().map((v) => [v.hbcVersion, microtaskQueueSupported(v.path)] as const);
  console.log(`microtask-queue support: ${JSON.stringify(seen)}`);
  for (const [ver, ok] of seen) if (ver >= 96) assert.equal(ok, true, `v${ver}`);
});

test("determinism: --epoch takes milliseconds or an ISO date, and refuses anything else", () => {
  assert.equal(parseEpoch("1000"), 1000);
  assert.equal(parseEpoch("-5"), -5);
  assert.equal(parseEpoch("2026-01-01T00:00:00Z"), EPOCH);
  assert.throws(() => parseEpoch("soon"), /--epoch/);
  assert.throws(() => parseEpoch(undefined), /--epoch/);
});

// Mutation-check tests (det-d2, 2026-12-21): one per surviving mutation.
/** A minimal RN bundle: \`top\` runs at bundle evaluation, \`run\` inside runApplication. */
const app = (run: string, top = ""): string => `
var __m = {};
globalThis.__d = function (f, id) { __m[id] = { f: f, e: undefined }; };
globalThis.__r = function (id) {
  var m = __m[id];
  if (m.e === undefined) { var module = { exports: {} }; m.e = module.exports; m.f(globalThis, __r, null, null, module, module.exports, []); m.e = module.exports; }
  return m.e;
};
__d(function (g, r, i, a, module, exports) {
  exports.registerComponent = function () {};
  exports.runApplication = function () { ${run} };
  globalThis.RN$AppRegistry = exports;
}, 0);
__d(function (g, r) { r(0).registerComponent("App", function () { return null; }); }, 1);
__r(1);
${top}
`;
const lines = (r: BootTraceResult): string[] => vals(r).map((l) => l.join(" "));

test("determinism: native base64 pads, ExpoRandom's async source is seeded, every UUID is RFC 4122 v4", async () => {
  const r = boot(`var ec = ${tp("ExpoCrypto")}; var er = ${tp("ExpoRandom")};
    console.log(ec.getRandomBase64String(4), ec.getRandomBase64String(5));
    var us = []; for (var i = 0; i < 16; i++) us.push(ec.randomUUID()); console.log(us.join(" "));
    er.getRandomBase64StringAsync(3).then(function (s) { console.log("async", s); });`, { engine: nodeVmEngine() });
  const o = vals(r);
  const s2 = makeStream(0, 2);
  const b64 = (n: number): string => Buffer.from(Array.from({ length: n }, () => Math.floor(s2() * 256))).toString("base64");
  assert.deepEqual(o[0], [b64(4), b64(5)]);
  assert.match(o[0]![0]!, /==$/);
  for (const u of o[1]![0]!.split(" ")) assert.match(u, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const asyncLine = o.find((l) => l[0] === "async");
  assert.ok(asyncLine !== undefined, JSON.stringify(o));
  assert.equal(asyncLine[1]!.length, 4);
  assert.notEqual(asyncLine[1], "undefined");
});

test("determinism: runApplication runs after the bundle's microtasks; clearTimeout and Timing.deleteTimer cancel; each turn restarts the creep count", () => {
  const r = boot(app(`
    console.log("run");
    var t = setTimeout(function () { console.log("cleared-fired"); }, 10); clearTimeout(t);
    var T = ${tp("Timing")}; T.createTimer(1, 10, 0, false); T.createTimer(2, 20, 0, false); T.deleteTimer(1);
    for (var i = 0; i < 6000; i++) Date.now();
    console.log("t", String(Date.now() - ${EPOCH}));`,
  `globalThis.__fbBatchedBridge = { callFunctionReturnFlushedQueue: function (m, f, a) { console.log("rn", String(a[0][0])); } };
   Promise.resolve().then(function () { console.log("boot.p"); });
   for (var i = 0; i < 6000; i++) Date.now();`), { engine: nodeVmEngine(), run: { horizonMs: 1000 } });
  assert.deepEqual(lines(r), ["boot.p", "run", "t 0", "rn 2"]);
  assert.equal(r.trace.records.filter((x) => x.k === "call" && (x as { fn: string }).fn === "host.clockCreep").length, 0);
});

test("determinism: meta v2 records the engine's job-queue mode (fifo engine)", () => {
  const fifo = { ...nodeVmEngine(), microtasks: (): "fifo" => "fifo" };
  assert.equal(meta(boot(app(`console.log("run");`), { engine: fifo, run: { horizonMs: 100 } }))!.microtasks, "fifo");
});

test("determinism: the probe requires the job to run after the script (a VM that ignores the flag silently is not supported)", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-mtq-stub-"));
  try {
    const vm = join(dir, "silent.sh");
    writeFileSync(vm, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal(microtaskQueueSupported(vm), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("determinism: in engine mode queueMicrotask uses the engine job queue, not a bundle-replaced Promise (Hermes)", { skip: hermes === null ? "no Hermes VM" : false }, () => {
  const r = boot(app(`
    globalThis.Promise = { resolve: function () { return { then: function (f) { setTimeout(f, 50); } }; } };
    queueMicrotask(function () { console.log("q"); });
    setTimeout(function () { console.log("T0"); }, 0);`), { vm: hermes!.path, run: { horizonMs: 1000 } });
  if (meta(r)!.microtasks === "engine") assert.deepEqual(lines(r), ["q", "T0"]);
});
