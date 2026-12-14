// Advisory machine-wide slots for whole-bundle runs (`decompile` of a whole
// bundle, `init`, `export`, `equiv --boot`). Each one wants several GB of heap;
// two or three started at once by parallel agents swap the machine into the
// ground (haiku-exp round 1, F6). So a heavy run takes one of N slot files
// (`~/.cache/hbc2js/heavy-<n>.lock`, N = HBC2JS_HEAVY_SLOTS, default 1) and,
// when all are held, waits and says so on stderr instead of starting.
// A slot whose recorded pid is no longer running is stale and taken over.
// Escape hatches: `--no-lock`, HBC2JS_HEAVY_SLOTS=0. A heap re-exec child
// inherits HBC2JS_HEAVY_LOCK_HELD so it never waits on its own parent.
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HELD_ENV = "HBC2JS_HEAVY_LOCK_HELD";

export interface HeavySlot {
  readonly path: string;
  release(): void;
}

export interface HeavyLockOptions {
  readonly dir?: string;
  readonly slots?: number;
  readonly pollMs?: number;
  /** Give up (return null) after this long; default wait forever. */
  readonly timeoutMs?: number;
  readonly label?: string;
  readonly log?: (line: string) => void;
}

export function heavyLockDir(): string {
  return process.env.HBC2JS_LOCK_DIR ?? join(homedir(), ".cache", "hbc2js");
}

export function heavySlotCount(): number {
  const raw = process.env.HBC2JS_HEAVY_SLOTS;
  if (raw === undefined || raw === "") return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function holderOf(path: string): { pid: number; what: string } | null {
  try {
    const [pid, ...rest] = readFileSync(path, "utf8").split("\n");
    return { pid: Number(pid), what: rest.join(" ").trim() };
  } catch {
    return null;
  }
}

function tryTake(path: string, label: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, `${process.pid}\n${label}\n`);
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const h = holderOf(path);
      if (h !== null && Number.isInteger(h.pid) && h.pid > 0 && alive(h.pid)) return false;
      rmSync(path, { force: true }); // stale (dead pid or unreadable): take it over
    }
  }
  return false;
}

/** Takes a heavy slot, waiting (synchronously) while all N are held. Returns
 *  null when locking is off (N = 0, or the parent already holds a slot) or the
 *  timeout passed. Released by `release()` and, as a fallback, at exit. */
export function acquireHeavySlot(opts: HeavyLockOptions = {}): HeavySlot | null {
  if (process.env[HELD_ENV] !== undefined) return null;
  const slots = opts.slots ?? heavySlotCount();
  if (slots <= 0) return null;
  const dir = opts.dir ?? heavyLockDir();
  const label = opts.label ?? "hbc2js";
  const log = opts.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const pollMs = opts.pollMs ?? 2000;
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  let announced = false;
  for (;;) {
    for (let n = 0; n < slots; n++) {
      const path = join(dir, `heavy-${n}.lock`);
      if (!tryTake(path, label)) continue;
      if (announced) log(`hbc2js: got heavy slot ${n} after ${((Date.now() - started) / 1000).toFixed(0)}s`);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        const h = holderOf(path);
        if (h !== null && h.pid === process.pid) rmSync(path, { force: true });
      };
      process.on("exit", release);
      process.env[HELD_ENV] = String(n);
      return { path, release };
    }
    if (!announced) {
      const holders = Array.from({ length: slots }, (_, n) => holderOf(join(dir, `heavy-${n}.lock`)))
        .filter((h) => h !== null)
        .map((h) => `pid ${h.pid}${h.what !== "" ? ` (${h.what})` : ""}`);
      log(
        `hbc2js: waiting for heavy slot... all ${slots} held by ${holders.join(", ") || "another run"} ` +
          `(whole-bundle runs queue so they don't swap; HBC2JS_HEAVY_SLOTS=N allows N at once, --no-lock skips the queue)`,
      );
      announced = true;
    }
    if (opts.timeoutMs !== undefined && Date.now() - started >= opts.timeoutMs) return null;
    sleepSync(pollMs);
  }
}
