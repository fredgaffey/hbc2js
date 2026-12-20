// Calibration slowdown ŝ (spec-test-speed §3.6.2 / §3.6.6, L2).
//
// A fixed single-thread kernel (sha256 over 8 MB, 2·10⁶ Map/object operations, a fresh 64 MB buffer
// touched page by page) takes calibMs; one sample is the median of 3 repetitions.
//   ŝ = min(cap, max(1, calibMs / calibQuiet, ŝ_mem))
// calibQuiet is per host in <state>/calib.json: the 10th percentile of the last 200 samples taken
// on that host. Samples are recorded only when they are quiet (busy cores ≤ admission target and no
// memory overload), or by `node tools/test/calib.mjs --reference` (seeding, run in a quiet window).
// Unseeded: ŝ = max(1, ŝ_mem), reported as `calib: unseeded`.
//
// CLI:
//   node tools/test/calib.mjs --reference [--state DIR]     seed/refresh calibQuiet (5 samples)
//   node tools/test/calib.mjs --sample                      print one sample
//   node tools/test/calib.mjs --sampler FILE [--interval MS] [--parent PID]
//       append {t, calibMs, ŝ, ŝMem, busyCores, swapPagesS, pressure, load1, load5, cores} to FILE
//       every MS (default 20 s) until PID (default: parent) dies. Env: HBC2JS_CALIB_QUIET, cap.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { cpus, hostname, loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDirFor } from "./state-dir.mjs";

export const DEFAULT_CAP = 12;
export const QUIET_KEEP = 200;

const MB = 1024 * 1024;
let shaBuf = null;
/** One run of the kernel, in ms. Deterministic work; only the machine's state changes its time. */
export function kernelOnce() {
  const t0 = performance.now();
  if (!shaBuf) { shaBuf = Buffer.alloc(8 * MB); for (let i = 0; i < shaBuf.length; i += 4096) shaBuf[i] = i & 0xff; }
  createHash("sha256").update(shaBuf).digest();
  const m = new Map();
  let acc = 0;
  for (let i = 0; i < 1_000_000; i++) { const o = { k: i, v: i * 7 }; m.set(i & 0xffff, o); acc += m.get((i * 31) & 0xffff)?.v ?? 0; }
  const big = new Uint8Array(64 * MB); // fresh: under memory pressure this pays for reclaim
  for (let i = 0; i < big.length; i += 4096) big[i] = 1;
  if (acc < 0 || big[0] !== 1) throw new Error("unreachable");
  return performance.now() - t0;
}

/** One sample: the median of `reps` kernel runs. */
export function calibSample(reps = 3, run = kernelOnce) {
  return median(Array.from({ length: reps }, () => run()));
}

export function median(xs) {
  const s = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Nearest-rank percentile (p in 0..100). */
export function percentile(xs, p) {
  const s = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** §3.6.6 use 2. Linux with PSI: 1/(1 − some10/100). Otherwise (macOS, Linux without PSI):
 *  1 + (swapIn + swapOut MB/s)/10, then ×2 at warn and ×4 at critical. */
export function slowdownMem(r) {
  if (!r) return 1;
  if (typeof r.psiSome10 === "number") return r.psiSome10 >= 100 ? Infinity : 1 / (1 - r.psiSome10 / 100);
  const rate = (r.swapInMBs ?? 0) + (r.swapOutMBs ?? 0);
  const k = r.pressure === "critical" ? 4 : r.pressure === "warn" ? 2 : 1;
  return (1 + rate / 10) * k;
}

/** ŝ = min(cap, max(1, calibMs/calibQuiet, ŝ_mem)); calibQuiet null (unseeded) drops the CPU term. */
export function slowdown({ calibMs, calibQuiet, mem = 1, cap = DEFAULT_CAP }) {
  const cpu = calibQuiet && calibMs ? calibMs / calibQuiet : 1;
  return Math.min(cap, Math.max(1, cpu, Number.isFinite(mem) || mem === Infinity ? mem : 1));
}

export const capFromEnv = (env = process.env) => { const n = Number(env.HBC2JS_SLOWDOWN_CAP); return Number.isFinite(n) && n >= 1 ? n : DEFAULT_CAP; };
// Same resolution as tools/run-tests.mjs (state-dir.mjs); the runner also passes HBC2JS_STATE_DIR down.
export const stateDirFromEnv = (env = process.env) => stateDirFor(env);
/** Stable per-host key: HBC2JS_HOST, else (macOS) `scutil --get LocalHostName` (os.hostname() there
 *  follows DHCP/reverse DNS and changes with the network), else the short hostname. */
let hostCache = null;
export function hostKey(env = process.env) {
  if (env.HBC2JS_HOST) return env.HBC2JS_HOST;
  if (hostCache) return hostCache;
  let h = null;
  if (process.platform === "darwin") {
    try { h = execFileSync("scutil", ["--get", "LocalHostName"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { /* fall back */ }
  }
  hostCache = h ?? (hostname().split(".")[0] || "localhost");
  return hostCache;
}

/** A sample counts toward calibQuiet only if the machine was quiet by admission's measure. */
export function isQuietSample(r, { target = 8, swapMax = 1000 } = {}) {
  if (!r || r.busyCores == null) return false;
  if (r.pressure === "warn" || r.pressure === "critical") return false;
  if (r.swapPagesS != null && r.swapPagesS > swapMax) return false;
  return r.busyCores <= target;
}

/** calib.json: {hosts: {<host>: {samples: [{t, ms, source}], quietMs}}}. */
export function readCalib(stateDir) {
  try { return JSON.parse(readFileSync(join(stateDir, "calib.json"), "utf8")); } catch { return { hosts: {} }; }
}
export function quietOf(store, host = hostKey()) {
  return store?.hosts?.[host]?.quietMs ?? null;
}
/** Pure: append samples, keep the last 200, recompute quietMs as their 10th percentile. */
export function addCalibSamples(store, host, samples) {
  const out = { hosts: { ...(store?.hosts ?? {}) } };
  const h = out.hosts[host] ?? { samples: [] };
  const all = [...h.samples, ...samples].slice(-QUIET_KEEP);
  out.hosts[host] = { samples: all, quietMs: percentile(all.map((s) => s.ms), 10) };
  return out;
}
export function writeCalib(stateDir, store) {
  mkdirSync(stateDir, { recursive: true });
  const p = join(stateDir, "calib.json");
  writeFileSync(`${p}.tmp`, JSON.stringify(store));
  renameSync(`${p}.tmp`, p);
}

/** Last sample of a slowdown.jsonl (null if missing/empty). Cached for `ttlMs`. */
const tailCache = new Map();
export function lastSample(file, { ttlMs = 2000, now = Date.now() } = {}) {
  if (!file) return null;
  const c = tailCache.get(file);
  if (c && now - c.at < ttlMs) return c.v;
  let v = null;
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    v = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  } catch { v = null; }
  tailCache.set(file, { at: now, v });
  return v;
}
export function readSamples(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
/** Max ŝ over [start, end]: the samples inside plus the one just before start (startLoadMonitor's rule). */
export function maxSlowdownBetween(samples, start, end) {
  let before = null, max = null;
  for (const s of samples) {
    const v = s["ŝ"];
    if (typeof v !== "number") continue;
    if (s.t < start) { if (!before || s.t >= before.t) before = s; continue; }
    if (s.t <= end) max = max == null ? v : Math.max(max, v);
  }
  if (before) max = max == null ? before["ŝ"] : Math.max(max, before["ŝ"]);
  return max;
}

/** ŝ_now: the latest sample of $HBC2JS_SLOWDOWN_FILE, or null outside a run. */
export function currentSlowdown(env = process.env) {
  const s = lastSample(env.HBC2JS_SLOWDOWN_FILE);
  return typeof s?.["ŝ"] === "number" ? s["ŝ"] : null;
}
export function calibQuietFromEnv(env = process.env) {
  const n = Number(env.HBC2JS_CALIB_QUIET);
  if (Number.isFinite(n) && n > 0) return n;
  return env.HBC2JS_CALIB_QUIET === undefined ? quietOf(readCalib(stateDirFromEnv(env)), hostKey(env)) : null;
}

/** One sampler line from a calib sample and a mem/cpu reading (mem.mjs `between`). */
export function sampleLine({ t, calibMs, calibQuiet, reading, cap }) {
  const mem = slowdownMem(reading);
  return { t, calibMs: round(calibMs), "ŝ": round(slowdown({ calibMs, calibQuiet, mem, cap })), "ŝMem": round(Math.min(cap, mem)),
    busyCores: round(reading?.busyCores), swapPagesS: round(reading?.swapPagesS), pressure: reading?.pressure ?? null,
    load1: round(loadavg()[0]), load5: round(loadavg()[1]), cores: cpus().length };
}
const round = (x) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 100) / 100 : x ?? null);

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const stateDir = arg("--state") ?? stateDirFromEnv();
  if (argv.includes("--reference")) {
    kernelOnce(); // warm the JIT
    const ms = Array.from({ length: 5 }, () => calibSample());
    const store = addCalibSamples(readCalib(stateDir), hostKey(), ms.map((m) => ({ t: Date.now(), ms: round(m), source: "reference" })));
    writeCalib(stateDir, store);
    console.log(JSON.stringify({ host: hostKey(), samplesMs: ms.map(round), quietMs: quietOf(store), file: join(stateDir, "calib.json") }));
    return;
  }
  if (argv.includes("--sample")) { console.log(JSON.stringify({ calibMs: round(calibSample()) })); return; }
  const file = arg("--sampler");
  if (file) {
    const { probe, between } = await import("./mem.mjs");
    const interval = Number(arg("--interval") ?? 20_000);
    const parent = Number(arg("--parent") ?? process.ppid);
    const calibQuiet = calibQuietFromEnv();
    const cap = capFromEnv();
    mkdirSync(dirname(file), { recursive: true });
    let prev = probe();
    const alive = () => { try { process.kill(parent, 0); return true; } catch { return false; } };
    for (;;) {
      await new Promise((r) => setTimeout(r, interval));
      if (!alive()) return;
      const calibMs = calibSample();
      const cur = probe();
      appendFileSync(file, JSON.stringify(sampleLine({ t: Date.now(), calibMs, calibQuiet, reading: between(prev, cur), cap })) + "\n");
      prev = cur;
    }
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv.slice(2));
