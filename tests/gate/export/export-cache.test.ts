// Findings row 7 (burn 2026-12-14): an uncached rn-template export takes ~600 s at
// load ~200, but `exportTo` spawned it with no timeout, so the preload's blanket
// 180 s spawnSync default SIGKILLed it, and several test files each ran the same
// cold export at once. Scaled down: the preload default is 400 ms here, the fake
// export sleeps 1200 ms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { exportTimeoutMs, normaliseExportArgs, EXPORT_TIMEOUT_CEILING_MS, EXPORT_TIMEOUT_FLOOR_MS } from "./export-cache.ts";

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
