// Disk cache + single-flight lock + budget-derived child timeout behind
// `exportTo` (tests/gate/export/support.ts). Split out so the unit test
// (export-cache.test.ts) can drive it with a fake, slow export command.
// See docs/TESTING.md "Test suite performance".
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { startBudget } from "../../support/budget.ts";

export interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const OUT_TOKEN = "\u0000OUT\u0000";

/** Floor = the preload's old blanket default; ceiling keeps a wedged child bounded. */
export const EXPORT_TIMEOUT_FLOOR_MS = 180_000;
export const EXPORT_TIMEOUT_CEILING_MS = 30 * 60_000;

/** The machine slowdown ŝ (>= 1) from the L2 calibration, via `startBudget` (1 unit, so it never trips):
 *  replaces the old HBC2JS_TIME_SCALE multiplier. 1 when unseeded / quiet. */
function measuredSlowdown(): number {
  return Math.max(1, startBudget("export-timeout-scale").end().slowdown);
}

/** Child timeout for one uncached export: the bundle's expected quiet-box time,
 *  scaled by the measured slowdown ŝ and by CPU oversubscription (1-min load / cores,
 *  never below 1), clamped to [floor, ceiling]. Measured: an uncached rn-template
 *  export takes ~600 s at load ~200, so the old fixed 180 s default killed it. */
export function exportTimeoutMs(
  expectedMs: number,
  opts: { load?: number; cores?: number; scale?: number; floorMs?: number; ceilingMs?: number } = {},
): number {
  const load = opts.load ?? loadavg()[0] ?? 0;
  const cores = Math.max(1, opts.cores ?? cpus().length);
  const scale = opts.scale ?? measuredSlowdown();
  const factor = Math.max(1, load / cores);
  const floor = opts.floorMs ?? EXPORT_TIMEOUT_FLOOR_MS;
  const ceiling = opts.ceilingMs ?? EXPORT_TIMEOUT_CEILING_MS;
  return Math.min(ceiling, Math.max(floor, Math.round(expectedMs * scale * factor)));
}

/** Flags whose value is the CLI default (src/cli.ts export parser) are dropped
 *  from the cache key, so `--substitute safe` shares the plain call's entry. */
const DEFAULT_FLAGS: Readonly<Record<string, string>> = { "--substitute": "safe", "--tier": "passes" };
export function normaliseExportArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const eq = a.indexOf("=");
    if (eq > 0 && DEFAULT_FLAGS[a.slice(0, eq)] === a.slice(eq + 1)) continue;
    if (DEFAULT_FLAGS[a] !== undefined && args[i + 1] === DEFAULT_FLAGS[a]) { i++; continue; }
    out.push(a);
  }
  return out;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

function readHit(root: string, out: string): CliRun | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(root, "meta.json"), "utf8")) as CliRun;
    cpSync(join(root, "tree"), out, { recursive: true });
    const back = (x: string): string => x.split(OUT_TOKEN).join(out);
    return { status: meta.status, stdout: back(meta.stdout), stderr: back(meta.stderr) };
  } catch { return undefined; }
}

/** Take `${root}.lock` (atomic mkdir, owner pid inside). Returns false if the
 *  entry appeared while waiting (caller re-reads it). Stale locks (dead pid, or no
 *  pid file after 30 s) are removed. Waits at most `maxWaitMs`, then throws. */
function acquire(root: string, maxWaitMs: number, pollMs: number, label: string): boolean {
  const lock = `${root}.lock`;
  const t0 = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let holder: number | undefined;
    try { holder = Number(readFileSync(join(lock, "pid"), "utf8")); } catch { /* being written */ }
    let stale = holder !== undefined && Number.isFinite(holder) && holder > 0 && !pidAlive(holder);
    if (holder === undefined) {
      try { stale = Date.now() - statSync(lock).mtimeMs > 30_000; } catch { continue; /* released */ }
    }
    if (stale) { rmSync(lock, { recursive: true, force: true }); continue; }
    if (Date.now() - t0 > maxWaitMs) {
      throw new Error(`exportTo: gave up after ${Date.now() - t0} ms waiting for pid ${holder} to finish exporting ${label} (lock ${lock})`);
    }
    sleepSync(pollMs);
    try { statSync(join(root, "meta.json")); return false; } catch { /* still running */ }
  }
}

export interface CachedExportOptions {
  /** Cache entry dir for this key (`<cacheDir>/<key>`). */
  readonly root: string;
  /** Fresh output dir for this caller. */
  readonly out: string;
  /** Bundle name for diagnostics. */
  readonly label: string;
  /** Command producing the export into `out`. */
  readonly file: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly lockPollMs?: number;
}

/** Cache hit -> copy; else single-flight: one process per key runs the export
 *  (explicit `timeoutMs`, never the preload default), the others wait and copy. */
export function cachedExport(o: CachedExportOptions): CliRun {
  const hit = readHit(o.root, o.out);
  if (hit !== undefined) return hit;
  mkdirSync(join(o.root, ".."), { recursive: true });
  const pollMs = o.lockPollMs ?? 500;
  if (!acquire(o.root, o.timeoutMs + 60_000, pollMs, o.label)) {
    const h = readHit(o.root, o.out);
    if (h !== undefined) return h;
  }
  try {
    const again = readHit(o.root, o.out); // holder finished between our checks
    if (again !== undefined) return again;
    const t0 = Date.now();
    const r = spawnSync(o.file, [...o.args], {
      encoding: "utf8", shell: false, timeout: o.timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024,
    });
    const elapsed = Date.now() - t0;
    if (r.error !== undefined && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new Error(`exportTo: export of ${o.label} killed after ${elapsed} ms (budget ${o.timeoutMs} ms, ${loadavg()[0]?.toFixed(1)} load on ${cpus().length} cores)\n${r.stderr ?? ""}`);
    }
    const run: CliRun = { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
    if (run.status === 0) {
      const tmp = `${o.root}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      try {
        mkdirSync(tmp, { recursive: true });
        cpSync(o.out, join(tmp, "tree"), { recursive: true });
        writeFileSync(join(tmp, "meta.json"), JSON.stringify({ status: run.status, stdout: run.stdout.split(o.out).join(OUT_TOKEN), stderr: run.stderr.split(o.out).join(OUT_TOKEN) }));
        renameSync(tmp, o.root);
      } catch {
        rmSync(tmp, { recursive: true, force: true }); // cache is best-effort
      }
    }
    return run;
  } finally {
    rmSync(`${o.root}.lock`, { recursive: true, force: true });
  }
}
