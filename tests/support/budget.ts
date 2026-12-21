// Load-aware perf budgets (spec-test-speed §3.6.2, L2). For the few tests whose claim IS a time bound:
//
//   const b = startBudget("harness-gate-tier");   // id in tests/perf/budgets.json
//   … measured work …
//   b.end();   // throws BudgetError {code: "ERR_HBC2JS_BUDGET", id, elapsedMs, budgetMs, ŝ, calibQuiet}
//
// budgetMs = units × calibQuiet × max ŝ over [start, end] (the samples inside plus the one just
// before start, from $HBC2JS_SLOWDOWN_FILE, written by tools/run-tests.mjs's sampler). Outside the
// runner, or on a host without a seeded calibQuiet, one calibration sample is taken at start and one at
// end; unseeded, calibQuiet := the smaller of the two and ŝ := 1, so the budget still scales with the
// machine. Explicit budgets carry no 3× slack: their units already include it.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { refKernel } from "../../tools/test/ref-kernel.mjs";
import { calibQuietFromEnv, calibSample, capFromEnv, maxSlowdownBetween, readSamples, slowdown } from "../../tools/test/calib.mjs";
import { repoRoot } from "./paths.ts";
import { tooBusyForTiming } from "./tiers.ts";

export const BUDGET_CODE = "ERR_HBC2JS_BUDGET";
type Env = Record<string, string | undefined>;
/** `units`: absolute budget (× calibQuiet × ŝ, startBudget). `ratio` + `ref`: same-process reference-ratio
 *  budget (checkRefRatio): measured ≤ ratio × the reference workload's time on the same host and cores. */
export type RatioSpec = number | { default: number; darwin?: number; linux?: number };
export type Budgets = Record<string, { units?: number; ratio?: RatioSpec; ref?: "serial" | "pool"; why: string }>;

/** The ratio for this OS: a number, or per process.platform with a required "default". Per-OS because
 *  process spawn and file creation cost differ by OS (macOS ~2x Linux relative to the kernel) and the
 *  tiers run is spawn/fs-heavy; core type, core count and quota still cancel within an OS. */
export function ratioFor(spec: RatioSpec | undefined, platform: string = process.platform): number | undefined {
  if (typeof spec === "number" || spec === undefined) return spec;
  const v = (spec as Record<string, number | undefined>)[platform];
  return typeof v === "number" ? v : spec.default;
}

export class BudgetError extends Error {
  readonly code = BUDGET_CODE;
  readonly "ŝ": number;
  readonly id: string;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly slowdown: number;
  readonly calibQuiet: number | null;
  constructor(id: string, elapsedMs: number, budgetMs: number, slowdown: number, calibQuiet: number | null, what = "elapsed") {
    super(`perf budget "${id}": ${what} ${Math.round(elapsedMs)} over the budget ${Math.round(budgetMs)} (ŝ ${slowdown.toFixed(2)}, calibQuiet ${calibQuiet ?? "unseeded"} ms)`);
    this.name = "BudgetError";
    this["ŝ"] = slowdown;
    this.id = id;
    this.elapsedMs = elapsedMs;
    this.budgetMs = budgetMs;
    this.slowdown = slowdown;
    this.calibQuiet = calibQuiet;
  }
}

let committed: Budgets | null = null;
export function loadBudgets(): Budgets {
  committed ??= JSON.parse(readFileSync(join(repoRoot(), "tests", "perf", "budgets.json"), "utf8")) as Budgets;
  return committed;
}

function unitsOf(id: string, budgets: Budgets): number {
  const b = budgets[id];
  if (!b) throw new Error(`perf budget id "${id}" is not in tests/perf/budgets.json`);
  if (!(typeof b.units === "number" && b.units > 0)) throw new Error(`perf budget id "${id}" has no absolute units (a ref-ratio budget: use checkRefRatio)`);
  return b.units;
}

/** $HBC2JS_SLOWDOWN_FLOOR (>= 1, default 1): a lower bound on ŝ for hosts that are slower than their
 *  calibration shows (CI sets 2.5, the value HBC2JS_TIME_SCALE had there). */
export function slowdownFloorFromEnv(env: Env): number {
  const n = Number(env["HBC2JS_SLOWDOWN_FLOOR"]);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

export interface BudgetOpts { env?: Env; budgets?: Budgets; now?: () => number; spot?: () => number;
  /** Load judgement for the unseeded, outside-the-runner case (default: the old load1 rule). */
  busy?: () => string | false }
export interface BudgetResult { elapsedMs: number; budgetMs: number; slowdown: number; calibQuiet: number | null; skipped?: string }

export function startBudget(id: string, opts: BudgetOpts = {}): { end(addMs?: number): BudgetResult } {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const units = unitsOf(id, opts.budgets ?? loadBudgets());
  const file = env["HBC2JS_SLOWDOWN_FILE"];
  const spot = opts.spot ?? (() => calibSample());
  const startCalib = file ? null : spot();
  const t0 = now();
  return {
    /** `addMs`: pretend the work took this much longer (HBC2JS_PERF_INJECT_MS red-checks). */
    end(addMs = 0): BudgetResult {
      const t1 = now();
      const elapsedMs = t1 - t0 + addMs;
      let quiet = calibQuietFromEnv(env);
      let s: number;
      if (file) {
        s = maxSlowdownBetween(readSamples(file), t0, t1) ?? 1;
        if (quiet == null) { // unseeded: the run's own calibration is the unit
          const ms = readSamples(file).map((x) => x.calibMs).filter((x): x is number => typeof x === "number");
          quiet = ms.length ? Math.min(...ms) : null;
        }
      } else {
        const endCalib = spot();
        if (quiet == null) { quiet = Math.min(startCalib!, endCalib); s = 1; }
        else s = slowdown({ calibMs: Math.max(startCalib!, endCalib), calibQuiet: quiet, cap: capFromEnv(env) });
      }
      s = Math.max(s, slowdownFloorFromEnv(env)); // CI: shared runners never reach a dev machine's throughput
      const budgetMs = units * (quiet ?? 100) * s;
      if (elapsedMs > budgetMs && !file && calibQuietFromEnv(env) == null) {
        // ŝ is unknowable here (no runner sampler, no seeded calibQuiet): the two spot samples can both
        // be quiet while the work in between was not. Over budget on a loaded machine is a skip with the
        // reason (counted as perf-skipped-under-load); over budget on a quiet one is still a failure.
        const why = (opts.busy ?? (() => tooBusyForTiming(0)))();
        if (why) return { elapsedMs, budgetMs, slowdown: s, calibQuiet: quiet, skipped: `budget "${id}" over (${Math.round(elapsedMs)} > ${Math.round(budgetMs)} ms), ŝ unknown: ${why}` };
      }
      if (elapsedMs > budgetMs) throw new BudgetError(id, elapsedMs, budgetMs, s, quiet);
      return { elapsedMs, budgetMs, slowdown: s, calibQuiet: quiet };
    },
  };
}

/** Relative claim (e.g. "a costs at most 12× b"): both measured in one interval, so ŝ cancels. */
export function budgetRatio(id: string, a: number, b: number, opts: Pick<BudgetOpts, "budgets"> = {}): number {
  const units = unitsOf(id, opts.budgets ?? loadBudgets());
  const ratio = a / b;
  if (!(ratio <= units)) throw new BudgetError(id, ratio, units, 1, null, "ratio");
  return ratio;
}

// ---- Same-process reference ratio (spec-test-speed §3.6.2, docs/TESTING.md "Reference-ratio budgets").
// The budget is a ratio to a fixed reference workload (tools/test/ref-kernel.mjs) timed in the same
// process, on the same cores, INTERLEAVED with the measured section (ref, test, ref, test, … ref):
//   ratio = min(test runs) / median(reference samples)  ≤  budgets[id].ratio   else BudgetError(id, ratio, budget, …, "ratio")
// Load noise only adds time, so the fastest test run is the least-disturbed one, and the median reference
// ignores a sample that a load spike (or the measured run's own load, for a sample taken during it) inflated.
// "serial": CPU ms of the kernel in this thread (single-threaded claims, e.g. P-1's decompile CPU ms; k = 3
// test runs via interleave/interleaveStep). "pool": wall ms of `jobs` kernel children run `concurrency` wide
// (claims about a process pool's wall time, e.g. the tiers run: one test run, bracketRun's samples before,
// during and after it), so core count, core type, spawn cost and oversubscription all cancel.

/** Pool width for a pool claim and its reference: one less than the CPUs this process may actually use:
 *  LB_CPUS (the cores an lb-sched job booked with --cpu, a quota no affinity call can see), else
 *  availableParallelism() (honours taskset/affinity; os.cpus() does not, and on a 4-core job of a 12-thread
 *  laptop it oversubscribed 3x and overran the job's memory allowance). */
export const poolWidth = (parallelism?: number, env: NodeJS.ProcessEnv = process.env): number =>
  Math.max(1, (parallelism ?? (Number(env["LB_CPUS"]) || availableParallelism())) - 1);

export const SERIAL_REF_REPS = 80; // ~100 ms CPU on an M-series core
export const POOL_REF_REPS = 30; // per child, ~40 ms + node startup

/** One serial reference sample: CPU ms of the kernel, min of `reps` runs. */
export function serialRefMs(samples = 3, run: () => void = () => { refKernel(SERIAL_REF_REPS); }): number {
  let best = Infinity;
  for (let i = 0; i < samples; i++) {
    const t0 = process.cpuUsage();
    run();
    const d = process.cpuUsage(t0);
    best = Math.min(best, (d.user + d.system) / 1000);
  }
  return best;
}

const KERNEL = join(repoRoot(), "tools", "test", "ref-kernel.mjs");
/** One pool child: `node <script> <reps>`; rejects unless it exits 0. */
export function refChild(script: string = KERNEL): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [script, String(POOL_REF_REPS)], { stdio: "ignore" });
    c.on("error", reject);
    c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ref-kernel child exited ${code}`))));
  });
}

/** One pool reference sample: wall ms of `jobs` kernel children (default 2 × concurrency) run
 *  `concurrency` wide; min of `samples` runs. */
export async function poolRefMs(concurrency: number, opts: { jobs?: number; samples?: number; child?: () => Promise<void>; now?: () => number } = {}): Promise<number> {
  const jobs = opts.jobs ?? 2 * concurrency;
  const child = opts.child ?? (() => refChild());
  const now = opts.now ?? (() => performance.now());
  let best = Infinity;
  for (let s = 0; s < (opts.samples ?? 2); s++) {
    const t0 = now();
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs)) }, async () => { while (next++ < jobs) await child(); }));
    best = Math.min(best, now() - t0);
  }
  return best;
}

/** Median of the samples (mean of the two middle ones for an even count); does not sort in place. */
export function median(xs: readonly number[]): number {
  const v = [...xs].sort((x, y) => x - y);
  const h = v.length >> 1;
  return v.length % 2 ? v[h]! : (v[h - 1]! + v[h]!) / 2;
}

/** Interleaved samples: test run i sits between reference samples i and i + 1. */
export interface Interleave { testMs: number[]; refMs: number[] }

/** One test run in the interleave: a reference sample first unless the last thing taken was one, then the run, then a reference sample. */
export function interleaveStep<T>(s: Interleave, run: () => T, msOf: (r: T) => number, ref: () => number): T {
  if (s.refMs.length <= s.testMs.length) s.refMs.push(ref());
  const r = run();
  s.testMs.push(msOf(r));
  s.refMs.push(ref());
  return r;
}

/** Continue `s` to `k` test runs: ref, test, ref, test, … ref. */
export function interleave(s: Interleave, k: number, run: () => number, ref: () => number): Interleave {
  while (s.testMs.length < k) interleaveStep(s, run, (x) => x, ref);
  return s;
}

/** One long test run (too long to repeat) with reference samples spread through it: `before` samples, one
 *  sample at each `duringAtMs` offset from the run's start while it is still running (the reference runs in
 *  child processes, so it perturbs the run only by the CPU it takes), and `after` samples. `elapsedMs` is
 *  the run alone. A during sample still in flight when the run ends is awaited before the after samples. */
export async function bracketRun<T>(run: () => Promise<T>, sample: () => Promise<number>, opts: { before?: number; after?: number; duringAtMs?: readonly number[]; now?: () => number; timer?: (fn: () => void, ms: number) => () => void } = {}): Promise<{ result: T; elapsedMs: number; refMs: number[] }> {
  const now = opts.now ?? (() => performance.now());
  const timer = opts.timer ?? ((fn: () => void, ms: number) => { const h = setTimeout(fn, ms); h.unref(); return () => clearTimeout(h); });
  const refMs: number[] = [];
  for (let i = 0; i < (opts.before ?? 2); i++) refMs.push(await sample());
  let live = true;
  let failed: { e: unknown } | undefined;
  const during: Promise<void>[] = [];
  const cancels = (opts.duringAtMs ?? []).map((ms) => timer(() => {
    if (live) during.push(sample().then((v) => { refMs.push(v); }, (e: unknown) => { failed ??= { e }; }));
  }, ms));
  const t0 = now();
  let result: T;
  try { result = await run(); } finally { live = false; for (const c of cancels) c(); }
  const elapsedMs = now() - t0;
  await Promise.all(during);
  if (failed) throw failed.e;
  for (let i = 0; i < (opts.after ?? 2); i++) refMs.push(await sample());
  return { result, elapsedMs, refMs };
}

export interface RefRatioResult { measuredMs: number; refMs: number; testMs: readonly number[]; refSamples: readonly number[]; ratio: number; budgetRatio: number }

/** Judge min(m.testMs) against budgets[id].ratio × median(m.refMs). Throws BudgetError (what "ratio"). */
export function checkRefRatio(id: string, m: { testMs: readonly number[]; refMs: readonly number[] }, opts: Pick<BudgetOpts, "budgets"> & { platform?: string } = {}): RefRatioResult {
  const b = (opts.budgets ?? loadBudgets())[id];
  if (!b) throw new Error(`perf budget id "${id}" is not in tests/perf/budgets.json`);
  const budgetRatio = ratioFor(b.ratio, opts.platform);
  if (!(typeof budgetRatio === "number" && budgetRatio > 0)) throw new Error(`perf budget id "${id}" has no reference ratio (an absolute budget: use startBudget)`);
  if (m.testMs.length === 0) throw new Error(`perf budget "${id}": needs at least one test run`);
  if (!(m.refMs.length > 0 && m.refMs.every((x) => x > 0))) throw new Error(`perf budget "${id}": reference time must be > 0 (samples ${JSON.stringify(m.refMs)})`);
  const measuredMs = Math.min(...m.testMs);
  const refMs = median(m.refMs);
  const ratio = measuredMs / refMs;
  const r: RefRatioResult = { measuredMs, refMs, testMs: m.testMs, refSamples: m.refMs, ratio, budgetRatio };
  if (!(ratio <= budgetRatio)) {
    const e = new BudgetError(id, ratio, budgetRatio, 1, null, "ratio");
    e.message = `perf budget "${id}": ratio ${ratio.toFixed(1)} over the budget ${budgetRatio} (test min ${Math.round(measuredMs)} ms of ${msList(m.testMs, 0)} / reference median ${refMs.toFixed(1)} ms of ${msList(m.refMs, 1)}) (${b.ref ?? "?"} reference)`;
    throw e;
  }
  return r;
}

const msList = (xs: readonly number[], digits: number): string => `[${xs.map((x) => x.toFixed(digits)).join(", ")}]`;

export const refRatioLine = (r: RefRatioResult): string =>
  `ref-ratio: test min ${Math.round(r.measuredMs)} ms of ${msList(r.testMs, 0)}, reference median ${r.refMs.toFixed(1)} ms of ${msList(r.refSamples, 1)}, ratio ${r.ratio.toFixed(2)}, budget ratio ${r.budgetRatio}`;
