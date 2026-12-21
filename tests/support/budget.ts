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
// process, on the same cores, immediately before and after the measured section:
//   refMs = max(min(before samples), min(after samples))     (max: a load change during the run errs to pass)
//   ratio = measuredMs / refMs  ≤  budgets[id].ratio           else BudgetError(id, ratio, budget, …, "ratio")
// "serial": CPU ms of the kernel in this thread (single-threaded claims, e.g. P-1's decompile CPU ms).
// "pool": wall ms of `jobs` kernel children run `concurrency` wide (claims about a process pool's wall time,
// e.g. the tiers run), so core count, core type, spawn cost and oversubscription all cancel.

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

export interface RefRatioResult { measuredMs: number; refMs: number; refBeforeMs: number; refAfterMs: number; ratio: number; budgetRatio: number }

/** Judge `measuredMs` against budgets[id].ratio × the reference time. Throws BudgetError (what "ratio"). */
export function checkRefRatio(id: string, m: { measuredMs: number; refBeforeMs: number; refAfterMs: number }, opts: Pick<BudgetOpts, "budgets"> & { platform?: string } = {}): RefRatioResult {
  const b = (opts.budgets ?? loadBudgets())[id];
  if (!b) throw new Error(`perf budget id "${id}" is not in tests/perf/budgets.json`);
  const budgetRatio = ratioFor(b.ratio, opts.platform);
  if (!(typeof budgetRatio === "number" && budgetRatio > 0)) throw new Error(`perf budget id "${id}" has no reference ratio (an absolute budget: use startBudget)`);
  if (!(m.refBeforeMs > 0 && m.refAfterMs > 0)) throw new Error(`perf budget "${id}": reference time must be > 0 (before ${m.refBeforeMs}, after ${m.refAfterMs})`);
  const refMs = Math.max(m.refBeforeMs, m.refAfterMs);
  const ratio = m.measuredMs / refMs;
  const r: RefRatioResult = { measuredMs: m.measuredMs, refMs, refBeforeMs: m.refBeforeMs, refAfterMs: m.refAfterMs, ratio, budgetRatio };
  if (!(ratio <= budgetRatio)) {
    const e = new BudgetError(id, ratio, budgetRatio, 1, null, "ratio");
    e.message = `perf budget "${id}": ratio ${ratio.toFixed(1)} over the budget ${budgetRatio} (measured ${Math.round(m.measuredMs)} ms / reference ${refMs.toFixed(1)} ms; before ${m.refBeforeMs.toFixed(1)}, after ${m.refAfterMs.toFixed(1)}) (${b.ref ?? "?"} reference)`;
    throw e;
  }
  return r;
}

export const refRatioLine = (r: RefRatioResult): string =>
  `ref-ratio: measured ${Math.round(r.measuredMs)} ms, reference ${r.refMs.toFixed(1)} ms (before ${r.refBeforeMs.toFixed(1)}, after ${r.refAfterMs.toFixed(1)}), ratio ${r.ratio.toFixed(2)}, budget ratio ${r.budgetRatio}`;
