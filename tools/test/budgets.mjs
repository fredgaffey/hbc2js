// Per-test baselines, load-aware timeouts and RSS aggregation (spec-test-speed §3.6.2 / §3.6.6, L2).
//
// Baselines live in <state>/baselines/<host>.json, in calibration units (ms / calibMs):
//   {tests: {"<file>\0<top-level title>": {obs: [units…≤10], p95u, n, lastSeen}},
//    files: {"<file>": {obs: [units…≤10], medianU, rssObs: [MB…≤10], p95RssMB}}}
// <file> is relative to the repo root, so worktrees share one baseline.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { median, percentile } from "./calib.mjs";

export const FLOOR_MS = 60_000;
export const NO_BASELINE_MS = 600_000;
export const CHILD_BASE_MS = 180_000;
export const CHILD_MAX_MS = 900_000;
export const KEEP_OBS = 10;
export const MAX_S_FOR_UPDATE = 2.0;

export const ceilMsFromEnv = (env = process.env) => {
  const n = Number(env.HBC2JS_TEST_TIMEOUT_CEIL);
  return Number.isFinite(n) && n > 0 ? n * 1000 : 1_800_000;
};
export const budgetsOn = (env = process.env) => env.HBC2JS_TEST_BUDGETS !== "off";
export const testKey = (file, title) => `${file}\u0000${title}`;

/** T = clamp(3 × p95u × calibQuiet × ŝ, 60 s, ceil); no baseline (or unseeded): 600 s × ŝ, capped. */
export function testTimeoutMs({ p95u = null, calibQuiet = null, s = 1, ceilMs = 1_800_000, floorMs = FLOOR_MS }) {
  const sn = s ?? 1;
  if (p95u == null || !calibQuiet) return Math.min(ceilMs, Math.round(NO_BASELINE_MS * sn));
  return Math.round(Math.min(ceilMs, Math.max(floorMs, 3 * p95u * calibQuiet * sn)));
}

/** Child default: min(180 s × ŝ_at_spawn, 900 s). */
export function childTimeoutMs(s) {
  return Math.round(Math.min(CHILD_BASE_MS * (s ?? 1), CHILD_MAX_MS));
}

/** Whether a run's durations may update the baselines (T-budget-3). Requires a seeded calibQuiet. */
export function runQualifies({ maxS, acceptance = false, rerun = false, seeded = true }) {
  if (acceptance || rerun || !seeded) return false; // unseeded: ŝ has no CPU term, so "≤ 2" means nothing
  return typeof maxS === "number" && maxS <= MAX_S_FOR_UPDATE;
}

export function readBaselines(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return { tests: {}, files: {} }; }
}
export function writeBaselines(path, b) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(b));
  renameSync(`${path}.tmp`, path);
}
export const baselinesPath = (stateDir, host) => join(stateDir, "baselines", `${host}.json`);

const push = (arr, v) => [...(arr ?? []), v].slice(-KEEP_OBS);
const r3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Pure. `tests`: [{file, title, durationMs}] of passed top-level tests; `calibMs`: the run's median
 * calibration sample; `rss`: [{file, peakRssMB}] (recorded whatever ŝ, RSS is not slowed by load).
 * Durations are used only when `qualifies`.
 */
export function updateBaselines(b, { tests = [], calibMs, qualifies, rss = [], now = new Date().toISOString() }) {
  const out = { tests: { ...(b?.tests ?? {}) }, files: { ...(b?.files ?? {}) } };
  if (qualifies && calibMs > 0) {
    const perFile = new Map();
    for (const t of tests) {
      if (typeof t.durationMs !== "number") continue;
      const u = t.durationMs / calibMs;
      const k = testKey(t.file, t.title);
      const obs = push(out.tests[k]?.obs, r3(u));
      out.tests[k] = { obs, p95u: percentile(obs, 95), n: (out.tests[k]?.n ?? 0) + 1, lastSeen: now };
      perFile.set(t.file, (perFile.get(t.file) ?? 0) + u);
    }
    for (const [f, u] of perFile) {
      const obs = push(out.files[f]?.obs, r3(u));
      out.files[f] = { ...(out.files[f] ?? {}), obs, medianU: median(obs) };
    }
  }
  const fileRss = new Map();
  for (const r of rss) if (typeof r.peakRssMB === "number") fileRss.set(r.file, Math.max(fileRss.get(r.file) ?? 0, r.peakRssMB));
  for (const [f, mb] of fileRss) {
    const rssObs = push(out.files[f]?.rssObs, Math.round(mb));
    out.files[f] = { ...(out.files[f] ?? {}), rssObs, p95RssMB: percentile(rssObs, 95) };
  }
  return out;
}

/**
 * Pure. rss.jsonl records → per top-level test peak RSS.
 *   {kind: "test", file, path, startMaxRssMB, maxRssMB, rssEndMB}
 *   {kind: "child", file, path, maxRssMB, argv0}
 * peakRssMB = the test's own high-water mark (process maxRSS at its end) + the largest child
 * attributed to it; riseMB = how much this test raised its process's high-water mark.
 */
export function peakRss(records) {
  const by = new Map();
  const get = (file, title) => {
    const k = testKey(file, title);
    if (!by.has(k)) by.set(k, { file, title, ownMaxRssMB: null, riseMB: null, childMaxRssMB: 0, children: 0 });
    return by.get(k);
  };
  for (const r of records) {
    const title = r.path?.[0];
    if (!r.file || title == null) continue;
    const e = get(r.file, title);
    if (r.kind === "child") { e.childMaxRssMB = Math.max(e.childMaxRssMB, r.maxRssMB ?? 0); e.children++; }
    else if (r.path.length === 1) { e.ownMaxRssMB = r.maxRssMB; e.riseMB = r.startMaxRssMB == null ? null : Math.max(0, r.maxRssMB - r.startMaxRssMB); }
  }
  return [...by.values()].map((e) => ({ ...e, peakRssMB: Math.round((e.ownMaxRssMB ?? 0) + e.childMaxRssMB) }))
    .sort((a, b) => b.peakRssMB - a.peakRssMB);
}

export function readJsonl(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

/** Passing top-level tests of a run, for updateBaselines: `verdicts` are readVerdict() results (one per
 *  outcomes.jsonl: a stage, or a heavy part of the gate stage), `rel` maps a file to its repo path. */
export function passedTopTests(verdicts, rel = (f) => f) {
  return verdicts.flatMap((v) => v?.outcomes ?? [])
    .filter((o) => o.path?.length === 1 && o.status === "pass" && o.file).map((o) => ({ file: rel(o.file), title: o.path[0], durationMs: o.durationMs }));
}
