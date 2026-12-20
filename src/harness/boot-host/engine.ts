// Landing plan boothost BH4/BH5: the engine port and the host's run policy.
// `bootWith` (boot-equiv.ts) assembles the boot source (prelude + bundle),
// applies the run policy (`RunPolicy`, here: by default one retry at 3x the
// clock on a kill, bootflake-1213) and parses the trace; an Engine only loads
// that source and runs it. `bootTrace` is the shim that picks the engine. The Hermes VM (source mode, or hermesc +
// `hermes -b`) is the only production adapter and the only one that yields a
// verdict. A Node `vm` stand-in lives in tests/support/node-vm-engine.ts and
// is never imported from src/ (pinned by tests/gate/harness/node-vm-engine.test.ts).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHermes } from "../hermes-vm.ts";
import type { HermesRunResult, HermesVm } from "../hermes-vm.ts";

/** A loaded boot program: run it (more than once, for the retry), then dispose. */
export type EngineProgram =
  | { readonly ok: true; run(timeoutMs: number): HermesRunResult; dispose(): void }
  | { readonly ok: false; readonly why: string };

export interface Engine {
  readonly kind: "hermes" | "node-vm";
  /** Reported as `BootTraceResult.vm`. */
  readonly vm: HermesVm;
  /** The program that parses the assembled source (named in refusals). */
  readonly parserPath: string;
  /** Whether that parser accepts class private members (else the host lowers them). */
  parsesPrivate(): boolean;
  /** Deterministic prelude D2: whether the engine drains its job queue
   *  (Promise jobs, \`HermesInternal.enqueueJob\`) after the script and after
   *  every task ("engine"), or runs jobs as FIFO tasks ("fifo"). Recorded in
   *  meta v2; the prelude's queueMicrotask follows it. */
  microtasks(): "engine" | "fifo";
  /** `timeoutMs` bounds a compile step, if the engine has one. */
  load(source: string, timeoutMs: number): EngineProgram;
}

export interface HermesEngineOptions {
  /** Compile with this hermesc and run `hermes -b` (spec 33 L2). */
  readonly hermesc?: string;
  readonly memoryLimitMb: number;
  /** Class-syntax support probe (boot-equiv's cached `classSyntaxSupported`). */
  readonly supportsPrivate: (exe: string, kind: "vm" | "hermesc") => boolean;
  /** Short excerpt of compiler output for the refusal reason. */
  readonly excerpt: (s: string) => string;
  /** Fix the job-queue mode instead of probing the VM for
   *  \`-Xmicrotask-queue\` ("engine" passes the flag, "fifo" does not). The
   *  probe spawns the VM once per path, which a stateful test stub would
   *  count as a run. */
  readonly microtasks?: "engine" | "fifo";
}

const microtaskProbe = new Map<string, boolean>();
/** Whether this VM accepts \`-Xmicrotask-queue\` (cached per VM path, like
 *  classSyntaxSupported): a one-line script must run and print under it. */
export function microtaskQueueSupported(vmPath: string): boolean {
  const hit = microtaskProbe.get(vmPath);
  if (hit !== undefined) return hit;
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-mtq-"));
  let ok = false;
  try {
    const f = join(dir, "p.js");
    writeFileSync(f, `Promise.resolve().then(function () { print("job"); }); print("sync");`);
    const r = spawnSync(vmPath, [MICROTASK_FLAG, f], { encoding: "utf8", timeout: 5000 });
    ok = r.status === 0 && r.stdout === "sync\njob\n";
  } catch {
    ok = false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  microtaskProbe.set(vmPath, ok);
  return ok;
}
export const MICROTASK_FLAG = "-Xmicrotask-queue";
/** Boot runs see UTC local time on every host (Mac, Linux, deb). */
export function bootEnv(): NodeJS.ProcessEnv {
  return { ...process.env, TZ: "UTC" };
}

export function hermesEngine(vm: HermesVm, o: HermesEngineOptions): Engine {
  const parserPath = o.hermesc ?? vm.path;
  const mtq = (): boolean => (o.microtasks !== undefined ? o.microtasks === "engine" : microtaskQueueSupported(vm.path));
  const flags = (): string[] => (mtq() ? [MICROTASK_FLAG] : []);
  return {
    kind: "hermes",
    vm,
    parserPath,
    parsesPrivate: () => o.supportsPrivate(parserPath, o.hermesc !== undefined ? "hermesc" : "vm"),
    microtasks: () => (mtq() ? "engine" : "fifo"),
    load(source, timeoutMs) {
      const dir = mkdtempSync(join(tmpdir(), "hbc2js-boot-equiv-"));
      const dispose = (): void => rmSync(dir, { recursive: true, force: true });
      try {
        const file = join(dir, "boot.js");
        writeFileSync(file, source);
        if (o.hermesc === undefined) {
          return { ok: true, dispose, run: (t) => runHermes(vm.path, file, { timeout: t, bytecode: false, quiet: true, memoryLimitMb: o.memoryLimitMb, vmFlags: flags(), env: bootEnv() }) };
        }
        const hbc = join(dir, "boot.hbc");
        const c = spawnSync(o.hermesc, ["-w", "-emit-binary", `-out=${hbc}`, file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: Math.max(timeoutMs, 120000) });
        if (c.status !== 0) {
          dispose();
          return { ok: false, why: `hermesc could not compile the prelude+bundle: ${o.excerpt(c.stderr !== "" ? c.stderr : String(c.error ?? c.status))}` };
        }
        return { ok: true, dispose, run: (t) => runHermes(vm.path, hbc, { timeout: t, bytecode: true, memoryLimitMb: o.memoryLimitMb, vmFlags: flags(), env: bootEnv() }) };
      } catch (e) {
        dispose();
        throw e;
      }
    },
  };
}

/** What the host does when a run is killed (timeout, signal): an
 *  environmental failure, never a result. Retry `retries` times, retry i at
 *  `clockFactor`^i times the base clock; still killed after the last one ->
 *  the boot is `incomplete` (docs/EQUIVALENCE.md §2.5, T2's unstable-VM rule). */
export interface RunPolicy {
  readonly retries: number;
  readonly clockFactor: number;
}

/** bootflake-1213: one retry at 3x the clock. */
export const BOOT_RUN_POLICY: RunPolicy = Object.freeze({ retries: 1, clockFactor: 3 });

/** Why a VM run did not finish on its own (bootflake-1213), or null: killed
 *  by the wall-clock budget, or by a signal (load, OOM killer, the output
 *  buffer cap). Its stdout is whatever was flushed before the kill. */
export function incompleteReason(raw: HermesRunResult, timeoutMs: number): string | null {
  if (raw.timedOut) return `the Hermes VM run timed out after ${timeoutMs} ms (HBC2JS_BOOT_TIMEOUT_MS) and its output is truncated`;
  if (raw.signal !== undefined && raw.signal !== null) return `the Hermes VM run was killed by ${raw.signal} and its output is truncated`;
  return null;
}

export interface PolicyRun {
  /** The last run (the first one that finished, or the last kill). */
  readonly raw: HermesRunResult;
  readonly retried: boolean;
  /** The clock the last run had. */
  readonly timeoutMs: number;
  /** Still killed after every retry: why, else null. */
  readonly incomplete: string | null;
}

/** Runs a loaded program under `policy` (pure in what `program.run` returns). */
export function runUnderPolicy(program: { run(timeoutMs: number): HermesRunResult }, timeoutMs: number, policy: RunPolicy = BOOT_RUN_POLICY): PolicyRun {
  if (!Number.isInteger(policy.retries) || policy.retries < 0 || !(policy.clockFactor >= 1)) throw new Error(`boot run policy needs a non-negative integer retries and clockFactor >= 1, got ${JSON.stringify(policy)}`);
  let clock = timeoutMs;
  let raw = program.run(clock);
  let n = 0;
  while (n < policy.retries && incompleteReason(raw, clock) !== null) {
    n++;
    clock = timeoutMs * policy.clockFactor ** n;
    raw = program.run(clock);
  }
  const why = incompleteReason(raw, clock);
  const note = n === 0 ? "" : n === 1 ? ` (also on the one retry at ${policy.clockFactor}x the clock)` : ` (also on all ${n} retries, the last at ${policy.clockFactor ** n}x the clock)`;
  return { raw, retried: n > 0, timeoutMs: clock, incomplete: why === null ? null : why + note };
}
