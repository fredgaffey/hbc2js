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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { calibQuietFromEnv, calibSample, capFromEnv, maxSlowdownBetween, readSamples, slowdown } from "../../tools/test/calib.mjs";
import { repoRoot } from "./paths.ts";
import { tooBusyForTiming } from "./tiers.ts";

export const BUDGET_CODE = "ERR_HBC2JS_BUDGET";
type Env = Record<string, string | undefined>;
export type Budgets = Record<string, { units: number; why: string }>;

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
