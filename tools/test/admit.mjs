// Gate admission (spec-test-speed §3.6.4, L4). run-tests.mjs calls admit() before the gate stage
// (and, stricter, before the rerun phase). Overloaded = busy cores over the upper bound with the
// calibration ŝ > 1.5 (ŝ is unknown until L2 lands: unknown counts as slow), or memory pressure ≥
// warn, or swapping above 1,000 pages/s. loadavg is logged, never a signal (benchmark 14 Dec: swap
// stalls push it to 20–50 at the same work). Waits at most HBC2JS_ADMIT_MAX_WAIT (15 min; rerun 10
// min), then starts anyway with reduced workers. Never deadlocks on load someone else owns.
// slots.json (governor, outside the repo) is read only when fresh and never blocks by itself.
// The gate publishes <state>/admission/<pid>.json for the governor; removed on exit.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { between, probe } from "./mem.mjs";

const envNum = (env, k, d) => (env[k] === undefined || env[k] === "" ? d : Number(env[k]));

export function admitConfig({ env = process.env, platform = process.platform, cores, slots = null }) {
  let enabled = true, why = "on";
  if (env.HBC2JS_ADMIT === "off") { enabled = false; why = "HBC2JS_ADMIT=off"; }
  else if (env.CI && env.HBC2JS_ADMIT !== "on") { enabled = false; why = "CI is set (HBC2JS_ADMIT=on forces admission)"; }
  else if (platform !== "darwin" && platform !== "linux") { enabled = false; why = `unsupported platform ${platform}`; }
  const target = envNum(env, "HBC2JS_ADMIT_TARGET", slots?.target_busy_cores ?? (platform === "darwin" ? Math.min(8, cores) : Math.max(1, Math.floor(0.8 * cores))));
  // §3.6.4 says "busyCores > 10 on the Mac": unreachable on a 10-core Mac, so cap at 0.9 × cores.
  const busyMax = envNum(env, "HBC2JS_ADMIT_BUSY_MAX", platform === "darwin" ? Math.min(10, 0.9 * cores) : 0.9 * cores);
  return { enabled, why, target, busyMax, swapMax: envNum(env, "HBC2JS_ADMIT_SWAP_PAGES_S", 1000),
    maxWaitMs: envNum(env, "HBC2JS_ADMIT_MAX_WAIT", 15 * 60_000), rerunMaxWaitMs: envNum(env, "HBC2JS_ADMIT_RERUN_MAX_WAIT", 10 * 60_000),
    pollMs: envNum(env, "HBC2JS_ADMIT_POLL_MS", 15_000) };
}

const memBad = (r, cfg) => r.pressure === "warn" || r.pressure === "critical" || (r.swapPagesS != null && r.swapPagesS > cfg.swapMax);

/** Gate threshold, or with strict the rerun threshold (busy ≤ target or ŝ ≤ 1.5, and swap/pressure clean). */
export function judge(r, cfg, { strict = false } = {}) {
  const slow = r.slowdown == null || r.slowdown > 1.5;
  const cpu = strict ? !(r.busyCores <= cfg.target || !slow) : r.busyCores > cfg.busyMax && slow;
  const memory = strict ? memBad(r, cfg) || (r.swapPagesS != null && r.swapPagesS >= cfg.swapMax) : memBad(r, cfg);
  const reasons = [...(cpu ? ["cpu"] : []), ...(memory ? ["memory"] : [])];
  return { overloaded: reasons.length > 0, reasons };
}

/** L' = max(2, min(L − ceil(busy − target), L_mem)), and never above L. */
export function reducedWorkers({ L, busyCores, target, Lmem }) {
  return Math.min(L, Math.max(2, Math.min(L - Math.ceil(busyCores - target), Lmem)));
}

/** §3.6.6 use 3, with the no-data defaults (light file 600 MB, heavy file 4 GB). */
export function memWorkerCap({ availMB, reserveMB, H = 1, lightMB = 600, heavyMB = 4096 }) {
  return Math.max(2, Math.floor((availMB - reserveMB - H * heavyMB) / lightMB));
}

export const defaultReserveMB = (env = process.env) => envNum(env, "HBC2JS_MEM_RESERVE_MB", Math.max(4096, Math.round((0.12 * totalmem()) / 1048576)));

export function readSlots(path, now = Date.now()) {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const ageMs = now - Date.parse(data.written_at);
    if (!Number.isFinite(ageMs)) return null;
    return { fresh: ageMs < 10 * 60_000 && ageMs > -5 * 60_000, ageMs, data };
  } catch { return null; }
}

const f1 = (n) => (n == null ? "n/a" : Number(n).toFixed(1));
const int = (n) => (n == null ? "n/a" : Math.round(n).toLocaleString("en-US"));
export function describe(r, cfg) {
  let s = `busy ${f1(r.busyCores)}/${cfg.target} cores, swap ${int(r.swapPagesS)} pages/s, ŝ ${f1(r.slowdown)}, load5 ${f1(r.load5)}`;
  if (r.pressure && r.pressure !== "normal") s += `, pressure ${r.pressure}`;
  if (r.slots) s += `, governor mode ${r.slots.mode}, compute_launch_ok_now ${r.slots.compute_launch_ok_now}`;
  return s;
}

export async function admit({ mode, cfg, read, sleep = (ms) => new Promise((res) => setTimeout(res, ms)), now = Date.now,
  log = (s) => console.log(s), L = null, reserveMB = defaultReserveMB(), onState = () => {} }) {
  const strict = mode === "rerun";
  const maxWaitMs = strict ? cfg.rerunMaxWaitMs : cfg.maxWaitMs;
  const base = { mode, maxWaitMs, L, Lprime: null, Hprime: null, Lmem: null, reasons: [], waitedS: 0, reading: null };
  if (!cfg.enabled) return { ...base, decision: "off", why: cfg.why };
  let start = null; // the wait is counted from the first reading (its sampling window is not waiting)
  let lastLog = null;
  for (;;) {
    const r = await read();
    start ??= now();
    const j = judge(r, cfg, { strict });
    const waited = now() - start;
    const waitedS = Math.round(waited / 1000);
    if (!j.overloaded) { onState("running", r); return { ...base, decision: "admitted", waitedS, reading: r }; }
    if (waited >= maxWaitMs) {
      onState("running", r);
      const rec = { ...base, decision: "admitted-under-load", reasons: j.reasons, waitedS, reading: r };
      if (!strict && L != null) {
        rec.Lmem = r.availMB != null ? memWorkerCap({ availMB: r.availMB, reserveMB, H: 1 }) : L;
        rec.Lprime = reducedWorkers({ L, busyCores: r.busyCores ?? cfg.target, target: cfg.target, Lmem: rec.Lmem });
        rec.Hprime = 1;
      }
      return rec;
    }
    onState("waiting", r);
    if (lastLog === null || waited - lastLog >= 60_000) {
      log(`admission: waiting${strict ? " (rerun)" : ""}, ${describe(r, cfg)}, ${Math.floor(waited / 60_000)} min`);
      lastLog = waited;
    }
    await sleep(cfg.pollMs);
  }
}

/**
 * Production reader: busy cores and swap rate averaged over the last ≤ 60 s of probes (the first
 * reading waits sampleMs for a second probe), overridden by a fresh slots.json's busy_cores /
 * swap_pages_s (they cover non-node work too). `fake` (HBC2JS_ADMIT_FAKE, a JSON reading) is a test hook.
 */
export function makeReader({ first = probe(), sampleMs = 3000, slotsPath = null, fake = null, sleep = (ms) => new Promise((res) => setTimeout(res, ms)) } = {}) {
  const hist = [first];
  return async () => {
    if (fake) return { slowdown: null, ...fake };
    const age = Date.now() - hist[hist.length - 1].t;
    if (hist.length === 1 && age < sampleMs) await sleep(sampleMs - age);
    const cur = probe();
    while (hist.length > 1 && cur.t - hist[0].t > 60_000 && cur.t - hist[1].t >= sampleMs) hist.shift();
    const r = { ...between(hist[0], cur), slowdown: null };
    hist.push(cur);
    const slots = slotsPath ? readSlots(slotsPath) : null;
    if (slots?.fresh) {
      const d = slots.data;
      r.slots = { mode: d.mode ?? null, compute_launch_ok_now: d.compute_launch_ok_now ?? null, ageS: Math.round(slots.ageMs / 1000), busy_cores: d.busy_cores ?? null, swap_pages_s: d.swap_pages_s ?? null };
      if (typeof d.busy_cores === "number") r.busyCores = d.busy_cores;
      if (typeof d.swap_pages_s === "number") r.swapPagesS = d.swap_pages_s;
    }
    return r;
  };
}

const startCache = new Map();
/** Process start time as printed by ps (LC_ALL=C), the identity half of the pid+start-time rule. */
export function procStart(pid) {
  if (startCache.has(pid)) return startCache.get(pid);
  let s = null;
  try { s = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { /* gone */ }
  if (pid === process.pid) startCache.set(pid, s);
  return s;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

export function writeAdmissionState(dir, info, { pid = process.pid, start = procStart(pid) } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${pid}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...info, pid, procStart: start, updatedAt: new Date().toISOString() }));
  renameSync(tmp, file);
  return file;
}

export function isStaleAdmission(file, { procStart: ps = procStart } = {}) {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (!alive(j.pid)) return true;
    const now = ps(j.pid);
    return Boolean(j.procStart && now && j.procStart !== now);
  } catch { return true; }
}

export function pruneStaleAdmissions(dir) {
  try {
    for (const n of readdirSync(dir)) if (n.endsWith(".json") && isStaleAdmission(join(dir, n))) rmSync(join(dir, n), { force: true });
  } catch { /* no dir yet */ }
}
