// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import { refusalForStatus } from "./contract.ts";
import { readStatusForShot } from "./status.ts";
import type { CaptureContext, HandlerArgs, HandlerResult } from "./types.ts";

// --- time (T6) -------------------------------------------------------------
//
// The three phases are named markers the HOST APP prints on the console
// during a cold launch: `HBC2JS_DEVICE_MARKER <phase> <elapsedMs>`, one line
// per phase per run, `<elapsedMs>` an integer number of milliseconds SINCE
// THE PROCESS'S OWN COLD START as the host measures it on-device (recommended:
// Android `SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()`;
// iOS a `systemUptime`/`mach_absolute_time()` diff against a timestamp taken
// at the very top of `application:didFinishLaunchingWithOptions:`). Because
// the value is already relative and computed on-device, `parseTimingMarkers`
// needs no external "t0" and no host/device clock alignment: it just extracts
// the three numbers straight out of already-captured logcat/os_log text,
// whatever surrounding prefix that platform's log tool adds. If a marker line
// appears more than once in one run's log, the FIRST occurrence wins.
export const TIMING_MARKER_NAMES: readonly string[] = ["launch", "firstContentCommit", "interactive"];

// Cold launches are expensive (force-stop, clear from recents, launch, wait
// for markers) -- 5 is enough for a median+range to mean something without
// making a hand-run take minutes; `--runs N` overrides it.
export const DEFAULT_TIME_RUNS = 5;

export type TimingMarkers = Record<string, number | null>;

/**
 * Pure. Extracts the three phase markers from one already-captured run's
 * logcat/os_log text. A phase whose marker line never appears is `null` --
 * NEVER backfilled from another phase (spec's "time-to-usable, never
 * time-to-first-render": a run that never became interactive must say so).
 */
export function parseTimingMarkers(logText: string | null | undefined, markerNames: readonly string[] = TIMING_MARKER_NAMES): TimingMarkers {
  const text = logText ?? "";
  const result: TimingMarkers = {};
  for (const name of markerNames) {
    const re = new RegExp(`HBC2JS_DEVICE_MARKER\\s+${name}\\s+(\\d+)`);
    const m = text.match(re);
    result[name] = m ? Number(m[1]) : null;
  }
  return result;
}

/** Pure. Median of a plain array of numbers; `null` when the array is empty. */
export function medianOf(values: readonly number[] | null | undefined): number | null {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2 : (sorted[mid] as number);
}

/**
 * Pure. Spread statistic: min-max range (chosen because `--runs` is typically small since each run is a
 * real cold launch, where IQR/MAD would have too few samples to mean
 * anything; min-max is the plain "worst case minus best case" a runner can
 * read off the terminal without doing more arithmetic). `null` when empty,
 * `0` for a single value.
 */
export function spreadOf(values: readonly number[] | null | undefined): number | null {
  if (!values || values.length === 0) return null;
  return Math.max(...values) - Math.min(...values);
}

export interface AggregatedTiming {
  perRun: TimingMarkers[] | null;
  [key: string]: unknown;
}

/**
 * Pure. Aggregates N runs' `{launch, firstContentCommit, interactive}`
 * (each ms|null, from `parseTimingMarkers`) into the `time` payload shape
 * (spec §5.3): a median + a spread per phase, each with a `*Source` naming
 * how many of the N runs actually had that marker, plus the raw `perRun`
 * array. A phase with zero non-null values across all runs reports
 * `null`/`null`/"no-runs-with-marker" -- honest, never averaged over nothing.
 */
export function aggregateTimingRuns(perRun: readonly TimingMarkers[] | null | undefined): AggregatedTiming {
  const runs = perRun ?? [];
  const out: AggregatedTiming = { perRun: runs.length > 0 ? [...runs] : null };
  for (const phase of TIMING_MARKER_NAMES) {
    const values = runs
      .map((r) => r[phase])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    out[phase] = medianOf(values);
    out[`${phase}Spread`] = spreadOf(values);
    out[`${phase}Source`] = values.length > 0
      ? `median-of-${values.length}-of-${runs.length}-runs`
      : "no-runs-with-marker";
  }
  return out;
}

/**
 * `time`'s verdict/measurement half (spec §5.3). Pure apart from the injected
 * `capture` object (`capture.coldLaunchRuns(n, ctx) -> string[]`, one raw
 * logcat/os_log text per run), never exercised in the gate with a real device
 * (spec §7). Gates on `refusalForStatus` the SAME way `shot` does, via the
 * same `--status-json`/`HBC2JS_DEVICE_STATUS_JSON`/`capture.status()` path
 * (`readStatusForShot`) -- one refusal gate, not a second one.
 */
export function handleTime({ detected, flags, env, capture }: HandlerArgs): HandlerResult {
  const coldLaunchRunsFn = capture.coldLaunchRuns;
  if (typeof coldLaunchRunsFn !== "function") {
    return {
      ok: false,
      reason: "time: not implemented for this capture (no cold-launch capability provided; " +
        "spec docs/specs/30-device.md impl item T6)",
      payload: {},
    };
  }

  const status = readStatusForShot(flags, env, capture);
  const refusal = refusalForStatus(status);
  if (refusal.refuse) {
    return { ok: false, reason: refusal.reason, payload: {} };
  }

  const runs = Number.isFinite(flags.runs) && (flags.runs as number) > 0 ? Math.floor(flags.runs as number) : DEFAULT_TIME_RUNS;
  const ctx: CaptureContext = {
    platform: detected.platform, serial: detected.serial, udid: detected.udid,
    app: flags.app ?? env.HBC2JS_DEVICE_APP ?? null,
  };

  let logs: string[];
  try {
    logs = coldLaunchRunsFn(runs, ctx);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: `capture failed: cold launch runs threw (${message})`, payload: {} };
  }
  if (!Array.isArray(logs) || logs.length === 0) {
    return {
      ok: false,
      reason: "capture failed: no cold-launch runs produced (coldLaunchRuns returned nothing)",
      payload: {},
    };
  }

  const perRun = logs.map((logText) => parseTimingMarkers(logText));
  const agg = aggregateTimingRuns(perRun);

  return {
    ok: true,
    reason: null,
    payload: { runs, ...agg },
  };
}
