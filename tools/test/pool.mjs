// Machine-wide worker-token pool (spec-test-speed §3.6.3, L3, benchmark revision 14 Dec): every
// tools/run-tests.mjs on the machine takes one token per test worker before it spawns, and gives it
// back when the worker's process exits. No daemon: a token is a directory `<dir>/t<i>` (i < total),
// created with mkdir, which is atomic on macOS and Linux (no flock). A heavy file additionally takes
// one of `<dir>/h<i>` (i < heavy <= 2). Each token dir holds owner.json {pid, procStart, label, at}.
// A token is stale when its pid is dead, or alive with a different `ps -o lstart` (pid reuse), or when
// it has no owner.json and is older than the grace (its creator died between mkdir and write).
// Reaping takes `<slot>.reap` (mkdir) and re-checks under it, so a fresh token is never removed.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { procStart } from "./admit.mjs";
import { pidAlive } from "./state-dir.mjs";

const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

/** total = HBC2JS_POOL_TOTAL, else min(8, cores) on darwin (the 14 Dec benchmark), cores elsewhere;
 *  heavy = min(2, HBC2JS_POOL_HEAVY ?? 2, total); HBC2JS_POOL=off disables. */
export function poolConfig({ env = process.env, platform = process.platform, cores }) {
  const total = posInt(env.HBC2JS_POOL_TOTAL) ?? (platform === "darwin" ? Math.min(8, cores) : cores);
  const heavy = Math.max(1, Math.min(2, total, posInt(env.HBC2JS_POOL_HEAVY) ?? 2));
  return { on: env.HBC2JS_POOL !== "off", total, heavy, minShare: Math.min(2, total) };
}

/** The pool directory: HBC2JS_POOL_DIR, else <state>/pool. */
export const poolDir = (stateDir, env = process.env) => env.HBC2JS_POOL_DIR || join(stateDir, "pool");

export function openPool({ dir, total, heavy, label = "", pid = process.pid, start, isAlive = pidAlive, startOf = procStart,
  now = Date.now, pollMs = 500, graceMs = 10_000, reapLockMs = 60_000 }) {
  mkdirSync(dir, { recursive: true });
  const myStart = start !== undefined ? start : startOf(pid);
  const startMemo = new Map(); // pid -> {s, at}: one ps per pid per 30 s
  const startOfCached = (p) => {
    const m = startMemo.get(p);
    if (m && now() - m.at < 30_000) return m.s;
    const s = startOf(p);
    startMemo.set(p, { s, at: now() });
    return s;
  };
  const readOwner = (path) => { try { return JSON.parse(readFileSync(join(path, "owner.json"), "utf8")); } catch { return null; } };
  function isStale(path) {
    const o = readOwner(path);
    if (!o || typeof o.pid !== "number") {
      try { return now() - statSync(path).mtimeMs > graceMs; } catch { return false; }
    }
    if (o.pid === pid && o.procStart === myStart) return false;
    if (!isAlive(o.pid)) return true;
    const s = o.procStart ? startOfCached(o.pid) : null;
    return Boolean(s && s !== o.procStart);
  }
  function reap(name) {
    const path = join(dir, name), lock = `${path}.reap`;
    try { mkdirSync(lock); } catch {
      try { if (now() - statSync(lock).mtimeMs > reapLockMs) rmSync(lock, { recursive: true, force: true }); } catch { /* gone */ }
      return false;
    }
    try {
      if (!isStale(path)) return false;
      rmSync(path, { recursive: true, force: true });
      return true;
    } finally { rmSync(lock, { recursive: true, force: true }); }
  }
  function take(name) {
    const path = join(dir, name);
    for (let i = 0; i < 2; i++) {
      try {
        mkdirSync(path);
        const tmp = join(path, `.owner.${pid}.tmp`);
        writeFileSync(tmp, JSON.stringify({ pid, procStart: myStart, label, at: new Date(now()).toISOString() }));
        renameSync(tmp, join(path, "owner.json"));
        return true;
      } catch (e) {
        if (e?.code !== "EEXIST" || i > 0 || !isStale(path) || !reap(name)) return false;
      }
    }
    return false;
  }
  function release(token) {
    for (const name of token?.names ?? []) {
      const path = join(dir, name);
      const o = readOwner(path);
      if (o && (o.pid !== pid || o.procStart !== myStart)) continue; // reaped and retaken: not ours
      rmSync(path, { recursive: true, force: true });
    }
    if (token) token.names = [];
  }
  const takeUpTo = (prefix, n, max) => {
    const got = [];
    for (let i = 0; i < max && got.length < n; i++) if (take(`${prefix}${i}`)) got.push(`${prefix}${i}`);
    return got;
  };
  /** {kind: "light", want, min} takes min..want total slots; {kind: "heavy"} takes one heavy slot and one
   *  total slot. All-or-nothing: below `min` nothing is kept, so no holder waits while holding. */
  function tryAcquire(spec) {
    if (spec.kind === "heavy") {
      const h = takeUpTo("h", 1, heavy);
      if (h.length === 0) return null;
      const t = takeUpTo("t", 1, total);
      if (t.length === 0) { release({ names: h }); return null; }
      return { kind: "heavy", names: [...h, ...t] };
    }
    const want = Math.max(1, Math.min(spec.want ?? 1, total));
    const min = Math.max(1, Math.min(spec.min ?? 1, want));
    const t = takeUpTo("t", want, total);
    if (t.length < min) { release({ names: t }); return null; }
    return { kind: "light", names: t };
  }
  function holders() {
    let names;
    try { names = readdirSync(dir).filter((n) => /^[th]\d+$/.test(n)); } catch { return []; }
    return names.map((name) => ({ name, owner: readOwner(join(dir, name)), stale: isStale(join(dir, name)) }));
  }
  /** Waits (polling every pollMs) until tryAcquire succeeds; never fails. onWait({waitedMs, held, total, pids}). */
  async function acquire(spec, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onWait } = {}) {
    const t0 = now();
    for (;;) {
      const token = tryAcquire(spec);
      if (token) return { token, waitedMs: now() - t0 };
      if (onWait) {
        const hs = holders().filter((h) => h.name.startsWith("t") && !h.stale);
        onWait({ waitedMs: now() - t0, held: hs.length, total, pids: [...new Set(hs.map((h) => h.owner?.pid).filter(Boolean))] });
      }
      await sleep(pollMs);
    }
  }
  return { dir, total, heavy, tryAcquire, acquire, release, holders };
}

/** `// @test-pool heavy` in the first 2 KB of a test file (spec §3.6.3 precedence 1). */
export function isHeavyFile(path) {
  try { return /^\/\/ @test-pool heavy\b/m.test(readFileSync(path, "utf8").slice(0, 2048)); } catch { return false; }
}
