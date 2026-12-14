// Findings row 7 (burn 2026-12-14): an uncached rn-template export takes ~600 s at
// load ~200, but `exportTo` spawned it with no timeout, so the preload's blanket
// 180 s spawnSync default SIGKILLed it, and several test files each ran the same
// cold export at once. Scaled down: the preload default is 400 ms here, the fake
// export sleeps 1200 ms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { cachedExport, exportTimeoutMs, normaliseExportArgs, EXPORT_TIMEOUT_CEILING_MS, EXPORT_TIMEOUT_FLOOR_MS } from "./export-cache.ts";

const DRIVER = join(repoRoot(), "tests", "gate", "export", "export-cache-driver.ts");
const PRELOAD = join(repoRoot(), "tools", "test", "default-timeouts.mjs");

interface DriverResult { status?: number | null; stdoutHasOut?: boolean; error?: string }

function drive(opts: { root: string; counter: string; sleepMs: number; timeoutMs: number }): Promise<DriverResult> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["--import", PRELOAD, DRIVER, JSON.stringify(opts)], {
      env: { ...process.env, HBC2JS_SYNC_CHILD_TIMEOUT_MS: "400" }, stdio: ["ignore", "pipe", "inherit"],
    });
    let s = "";
    c.stdout.on("data", (d: Buffer) => { s += d.toString(); });
    c.on("error", reject);
    c.on("close", () => { try { resolve(JSON.parse(s) as DriverResult); } catch { reject(new Error(`driver output: ${s}`)); } });
  });
}

function scratch(): { dir: string; root: string; counter: string } {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-export-cache-test-"));
  return { dir, root: join(dir, "cache", "key"), counter: join(dir, "runs.txt") };
}
const runsIn = (counter: string): number => readFileSync(counter, "utf8").split("\n").filter(Boolean).length;

test("findings row 7: an export slower than the preload default but inside its budget is not killed", async () => {
  const s = scratch();
  try {
    const r = await drive({ root: s.root, counter: s.counter, sleepMs: 1200, timeoutMs: 20_000 });
    assert.equal(r.error, undefined, `export was killed: ${r.error}`);
    assert.equal(r.status, 0);
    assert.equal(r.stdoutHasOut, true);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("findings row 7: an export past its budget fails with a message naming the bundle and elapsed time", async () => {
  const s = scratch();
  try {
    const r = await drive({ root: s.root, counter: s.counter, sleepMs: 5000, timeoutMs: 600 });
    assert.match(r.error ?? "", /export of fake-bundle\.hbc killed after \d+ ms \(budget 600 ms/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("findings row 7: two concurrent callers with the same cache key run the export once", async () => {
  const s = scratch();
  try {
    const [a, b] = await Promise.all([
      drive({ root: s.root, counter: s.counter, sleepMs: 1200, timeoutMs: 20_000 }),
      drive({ root: s.root, counter: s.counter, sleepMs: 1200, timeoutMs: 20_000 }),
    ]);
    assert.deepEqual([a.error, b.error], [undefined, undefined]);
    assert.deepEqual([a.status, b.status], [0, 0]);
    assert.deepEqual([a.stdoutHasOut, b.stdoutHasOut], [true, true]);
    assert.equal(runsIn(s.counter), 1, "the export command ran more than once for one key");
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("findings row 7: export budget scales with load and is clamped", () => {
  assert.equal(exportTimeoutMs(100_000, { load: 0, cores: 10, scale: 1 }), EXPORT_TIMEOUT_FLOOR_MS);
  assert.equal(exportTimeoutMs(100_000, { load: 50, cores: 10, scale: 1 }), 500_000);
  assert.equal(exportTimeoutMs(100_000, { load: 50, cores: 10, scale: 2 }), 1_000_000);
  assert.equal(exportTimeoutMs(100_000, { load: 2000, cores: 10, scale: 1 }), EXPORT_TIMEOUT_CEILING_MS);
});

test("test-suite audit: default-valued export flags do not change the cache key", () => {
  assert.deepEqual(normaliseExportArgs(["--substitute", "safe"]), []);
  assert.deepEqual(normaliseExportArgs(["--substitute=safe", "--tier", "passes"]), []);
  assert.deepEqual(normaliseExportArgs(["--substitute", "none", "--tier", "flat"]), ["--substitute", "none", "--tier", "flat"]);
});

// Mutation-testing additions (manual, 14 Dec): in-process, with a fast fake export command.
function direct(s: { dir: string; root: string; counter: string }, o: { exit?: number; timeoutMs?: number; sleepMs?: number } = {}) {
  const out = join(s.dir, "out");
  mkdirSync(out, { recursive: true });
  const fake = `const fs=require("node:fs");fs.appendFileSync(process.argv[1],"x\\n");` +
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(process.argv[3]));` +
    `fs.writeFileSync(require("node:path").join(process.argv[2],"EXPORT.json"),"{}");process.exit(Number(process.argv[4]));`;
  return () => cachedExport({ root: s.root, out, label: "fake.hbc", file: process.execPath,
    args: ["-e", fake, s.counter, out, String(o.sleepMs ?? 0), String(o.exit ?? 0)], timeoutMs: o.timeoutMs ?? 20_000, lockPollMs: 50 });
}
const runCount = (c: string): number => (existsSync(c) ? runsIn(c) : 0);

test("single-flight: a lock whose holder pid is dead, or that has no pid and is older than 30 s, is broken", () => {
  for (const pidless of [false, true]) {
    const s = scratch();
    try {
      mkdirSync(`${s.root}.lock`, { recursive: true });
      if (!pidless) writeFileSync(join(`${s.root}.lock`, "pid"), "999999");
      else { const old = (Date.now() - 120_000) / 1000; utimesSync(`${s.root}.lock`, old, old); }
      assert.equal(direct(s)().status, 0);
      assert.equal(runCount(s.counter), 1);
      assert.ok(!existsSync(`${s.root}.lock`), "lock released");
    } finally { rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test("single-flight: a fresh pid-less lock and a live holder are waited on; a waiter picks up the holder's entry", async () => {
  const s = scratch();
  try {
    mkdirSync(`${s.root}.lock`, { recursive: true }); // being created: no pid file yet, not old
    const helper = `const fs=require("node:fs"),p=require("node:path");const r=process.argv[1];setTimeout(()=>{` +
      `fs.mkdirSync(p.join(r,"tree"),{recursive:true});fs.writeFileSync(p.join(r,"tree","EXPORT.json"),"{}");` +
      `fs.writeFileSync(p.join(r,"meta.json"),JSON.stringify({status:0,stdout:"held",stderr:""}));fs.rmSync(r+".lock",{recursive:true,force:true});},700);`;
    const h = spawn(process.execPath, ["-e", helper, s.root], { stdio: "ignore" });
    const r = direct(s)();
    h.kill();
    assert.equal(r.stdout, "held", "served from the holder's entry");
    assert.equal(runCount(s.counter), 0, "did not compute");
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("single-flight: when the live holder fails (lock gone, no entry) the waiter computes itself", async () => {
  const s = scratch();
  try {
    const helper = `const fs=require("node:fs");setTimeout(()=>fs.rmSync(process.argv[1]+".lock",{recursive:true,force:true}),600);`;
    const h = spawn(process.execPath, ["-e", helper, s.root], { stdio: "ignore" });
    mkdirSync(`${s.root}.lock`, { recursive: true });
    writeFileSync(join(`${s.root}.lock`, "pid"), String(h.pid));
    const r = direct(s)();
    h.kill();
    assert.equal(r.status, 0);
    assert.equal(runCount(s.counter), 1);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("a failed export is not cached and releases the lock; so does a timed-out one", () => {
  const s = scratch();
  try {
    assert.equal(direct(s, { exit: 1 })().status, 1);
    assert.ok(!existsSync(s.root), "failure not cached");
    assert.ok(!existsSync(`${s.root}.lock`));
    assert.throws(() => direct(s, { sleepMs: 5000, timeoutMs: 400 })(), /killed after/);
    assert.ok(!existsSync(`${s.root}.lock`), "lock released after a timeout");
    assert.ok(!existsSync(s.root));
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test("export budget: factor never below 1, cores floored at 1, exact floor and ceiling", () => {
  assert.equal(exportTimeoutMs(400_000, { load: 5, cores: 10, scale: 1 }), 400_000);
  assert.equal(exportTimeoutMs(100_000, { load: 5, cores: 0, scale: 1 }), 500_000);
  assert.equal(EXPORT_TIMEOUT_FLOOR_MS, 180_000);
  assert.equal(EXPORT_TIMEOUT_CEILING_MS, 1_800_000);
});

test("cache key: only the exact default value of a default flag is dropped (a different value must keep its flag)", () => {
  assert.deepEqual(normaliseExportArgs(["--substitute=none"]), ["--substitute=none"]);
  assert.deepEqual(normaliseExportArgs(["--tier=flat", "--substitute=safe"]), ["--tier=flat"]);
  assert.deepEqual(normaliseExportArgs(["--out", "safe", "--name", "passes"]), ["--out", "safe", "--name", "passes"]);
  assert.deepEqual(normaliseExportArgs(["--substitute", "safe", "--substitute", "none"]), ["--substitute", "none"]);
});
