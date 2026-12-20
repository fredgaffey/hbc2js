// spec-test-speed §3.6.3 (L3, benchmark revision): one machine-wide worker-token pool shared by every
// tools/run-tests.mjs on the machine. Tokens are directories (mkdir is atomic on macOS and Linux) under
// <state>/pool; a token whose owner pid is dead (or whose pid was reused: different start time) is
// reaped. Heavy files take one of <= 2 heavy slots plus a normal slot. Fake pids, temp dirs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../support/paths.ts";
import { openPool, poolConfig } from "../../../tools/test/pool.mjs";

const DEAD = 999_999;
const tmp = () => mkdtempSync(join(tmpdir(), "hbc2js-pool-"));
const fake = (dir: string, total: number, heavy: number, extra: Record<string, unknown> = {}) =>
  openPool({ dir, total, heavy, pid: 4242, start: "S-4242", isAlive: (p: number) => p !== DEAD, startOf: (p: number) => `S-${p}`, ...extra });
const held = (dir: string) => readdirSync(dir).filter((n) => /^[th]\d+$/.test(n)).sort();

test("poolConfig: min(8, cores) on darwin, cores on linux, HBC2JS_POOL_TOTAL overrides, heavy <= 2, HBC2JS_POOL=off", () => {
  assert.deepEqual(poolConfig({ env: {}, platform: "darwin", cores: 10 }), { on: true, total: 8, heavy: 2, minShare: 2 });
  assert.equal(poolConfig({ env: {}, platform: "darwin", cores: 4 }).total, 4);
  assert.equal(poolConfig({ env: {}, platform: "linux", cores: 16 }).total, 16);
  assert.equal(poolConfig({ env: { HBC2JS_POOL_TOTAL: "3" }, platform: "darwin", cores: 10 }).total, 3);
  assert.equal(poolConfig({ env: { HBC2JS_POOL_TOTAL: "junk" }, platform: "linux", cores: 6 }).total, 6);
  assert.equal(poolConfig({ env: { HBC2JS_POOL_HEAVY: "5" }, platform: "linux", cores: 16 }).heavy, 2);
  assert.deepEqual(poolConfig({ env: { HBC2JS_POOL_TOTAL: "1" }, platform: "linux", cores: 16 }), { on: true, total: 1, heavy: 1, minShare: 1 });
  assert.equal(poolConfig({ env: { HBC2JS_POOL: "off" }, platform: "darwin", cores: 10 }).on, false);
});

test("acquire/release: light takes up to `want`, all-or-nothing below `min`; release frees exactly its slots", () => {
  const d = tmp();
  try {
    const p = fake(d, 3, 2);
    const a = p.tryAcquire({ kind: "light", want: 2, min: 1 });
    assert.equal(a?.names.length, 2);
    assert.equal(p.tryAcquire({ kind: "light", want: 2, min: 2 }), null, "only one slot left");
    assert.deepEqual(held(d), ["t0", "t1"], "a failed all-or-nothing take leaves nothing behind");
    const b = p.tryAcquire({ kind: "light", want: 2, min: 1 });
    assert.equal(b?.names.length, 1);
    assert.equal(p.holders().length, 3);
    p.release(a!);
    assert.deepEqual(held(d), ["t2"]);
    p.release(b!);
    p.release(b!); // idempotent
    assert.deepEqual(held(d), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("heavy sub-pool: at most `heavy` heavy holders, each also costs one of the total slots", () => {
  const d = tmp();
  try {
    const p = fake(d, 8, 2);
    const h1 = p.tryAcquire({ kind: "heavy" }), h2 = p.tryAcquire({ kind: "heavy" });
    assert.ok(h1 && h2);
    assert.equal(p.tryAcquire({ kind: "heavy" }), null, "third heavy waits although 6 slots are free");
    assert.equal(p.tryAcquire({ kind: "light", want: 8, min: 1 })?.names.length, 6, "heavy holders count against the total");
    const d2 = tmp();
    try {
      const q = fake(d2, 2, 2);
      const l = q.tryAcquire({ kind: "light", want: 2, min: 2 });
      assert.equal(q.tryAcquire({ kind: "heavy" }), null, "no total slot left for a heavy");
      assert.deepEqual(held(d2), ["t0", "t1"], "the heavy slot taken first was given back");
      q.release(l!);
      assert.ok(q.tryAcquire({ kind: "heavy" }));
    } finally { rmSync(d2, { recursive: true, force: true }); }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("stale recovery: dead owner pid, reused pid (start time differs), and an ownerless dir past the grace are reaped", () => {
  const d = tmp();
  try {
    const p = fake(d, 3, 1);
    const own = (slot: string, o: object | null) => {
      mkdirSync(join(d, slot), { recursive: true });
      if (o) writeFileSync(join(d, slot, "owner.json"), JSON.stringify(o));
    };
    own("t0", { pid: DEAD, procStart: `S-${DEAD}` }); // dead
    own("t1", { pid: 77, procStart: "S-older" }); // alive pid, different process
    own("t2", null); // being created right now: within grace, live
    assert.equal(p.holders().filter((h) => h.stale).length, 2);
    const a = p.tryAcquire({ kind: "light", want: 3, min: 1 });
    assert.deepEqual(a?.names.sort(), ["t0", "t1"]);
    assert.equal(p.tryAcquire({ kind: "light", want: 1, min: 1 }), null, "the fresh ownerless dir is not reaped");
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(join(d, "t2"), old, old);
    assert.deepEqual(p.tryAcquire({ kind: "light", want: 1, min: 1 })?.names, ["t2"]);
    // A live owner with the matching start time is never reaped.
    const d2 = tmp();
    try {
      const q = fake(d2, 1, 1);
      mkdirSync(join(d2, "t0"));
      writeFileSync(join(d2, "t0", "owner.json"), JSON.stringify({ pid: 77, procStart: "S-77" }));
      assert.equal(q.tryAcquire({ kind: "light", want: 1, min: 1 }), null);
      assert.ok(existsSync(join(d2, "t0", "owner.json")));
    } finally { rmSync(d2, { recursive: true, force: true }); }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("release never removes a slot that now belongs to someone else", () => {
  const d = tmp();
  try {
    const p = fake(d, 1, 1);
    const a = p.tryAcquire({ kind: "light", want: 1, min: 1 })!;
    writeFileSync(join(d, "t0", "owner.json"), JSON.stringify({ pid: 77, procStart: "S-77" })); // reaped + retaken
    p.release(a);
    assert.deepEqual(held(d), ["t0"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("waiting: acquire polls until a token frees, reports waitedMs and the wait status, never throws", async () => {
  const d = tmp();
  try {
    let t = 0;
    const p = fake(d, 1, 1, { now: () => t, pollMs: 1000 });
    const a = p.tryAcquire({ kind: "light", want: 1, min: 1 })!;
    let polls = 0;
    const waits: Array<{ waitedMs: number; held: number; total: number }> = [];
    const sleep = async (ms: number) => { t += ms; if (++polls === 3) p.release(a); };
    const r = await p.acquire({ kind: "light", want: 1, min: 1 }, { sleep, onWait: (s: { waitedMs: number; held: number; total: number }) => waits.push(s) });
    assert.deepEqual(r.token.names, ["t0"]);
    assert.equal(polls, 3);
    assert.ok(r.waitedMs >= 3000 && r.waitedMs < 4000, String(r.waitedMs));
    assert.equal(waits.length, 3);
    assert.equal(waits[0]!.held, 1);
    assert.equal(waits[0]!.total, 1);
    const free: unknown = await p.acquire({ kind: "heavy" }, { sleep: async () => assert.fail("must not wait") }).catch((e: unknown) => e);
    assert.equal(free instanceof Error, true, "heavy waits while the only total slot is held; sleep is called");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("mkdir atomicity across processes: 8 racing processes on a pool of 3 get exactly 3 tokens", async () => {
  const d = tmp();
  try {
    const mod = pathToFileURL(join(repoRoot(), "tools", "test", "pool.mjs")).href;
    const src = `const { openPool } = await import(${JSON.stringify(mod)});
      const p = openPool({ dir: ${JSON.stringify(d)}, total: 3, heavy: 1 });
      const t = p.tryAcquire({ kind: "light", want: 1, min: 1 });
      process.stdout.write(t ? "got" : "none");
      setTimeout(() => {}, 1500);`;
    const outs = await Promise.all(Array.from({ length: 8 }, () => new Promise<string>((res) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "pipe", "inherit"] });
      let o = "";
      c.stdout.on("data", (x) => { o += x; });
      c.on("exit", () => res(o));
    })));
    assert.equal(outs.filter((o) => o === "got").length, 3, outs.join(","));
    // All 8 have exited: their tokens are stale now and a new holder can take all 3.
    assert.equal(openPool({ dir: d, total: 3, heavy: 1 }).tryAcquire({ kind: "light", want: 3, min: 3 })?.names.length, 3);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// Mutation-testing additions (manual, 14 Dec): each fails against exactly the mutation named.
test("reap: a fresh `<slot>.reap` lock blocks reaping; a lock older than reapLockMs is broken", () => {
  const d = tmp();
  try {
    const p = fake(d, 1, 1, { reapLockMs: 1000 });
    mkdirSync(join(d, "t0"));
    writeFileSync(join(d, "t0", "owner.json"), JSON.stringify({ pid: DEAD, procStart: `S-${DEAD}` }));
    mkdirSync(join(d, "t0.reap"));
    assert.equal(p.tryAcquire({ kind: "light", want: 1, min: 1 }), null, "someone else is reaping t0");
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(join(d, "t0.reap"), old, old);
    assert.equal(p.tryAcquire({ kind: "light", want: 1, min: 1 }), null, "the stale reap lock is broken, not used, on this attempt");
    assert.ok(!existsSync(join(d, "t0.reap")), "stale reap lock removed");
    assert.deepEqual(p.tryAcquire({ kind: "light", want: 1, min: 1 })?.names, ["t0"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("reap re-checks staleness under the lock: a slot freshly retaken between the check and the reap survives", () => {
  const d = tmp();
  try {
    let calls = 0;
    const p = fake(d, 1, 1, { isAlive: () => (++calls > 1) }); // dead for the first look, alive for the re-check
    mkdirSync(join(d, "t0"));
    writeFileSync(join(d, "t0", "owner.json"), JSON.stringify({ pid: 77, procStart: "S-77" }));
    assert.equal(p.tryAcquire({ kind: "light", want: 1, min: 1 }), null);
    assert.ok(existsSync(join(d, "t0", "owner.json")), "the slot was not removed");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("a token held by this very process is never stale, even if liveness says otherwise", () => {
  const d = tmp();
  try {
    const p = fake(d, 1, 1, { isAlive: () => false });
    assert.ok(p.tryAcquire({ kind: "light", want: 1, min: 1 }));
    assert.equal(p.tryAcquire({ kind: "light", want: 1, min: 1 }), null);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("want above total is clamped to total (still acquirable), and release empties the token", () => {
  const d = tmp();
  try {
    const p = fake(d, 3, 1);
    const a = p.tryAcquire({ kind: "light", want: 5, min: 5 });
    assert.deepEqual(a?.names, ["t0", "t1", "t2"]);
    p.release(a!);
    assert.deepEqual(a!.names, []);
    assert.deepEqual(held(d), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
