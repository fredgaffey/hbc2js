// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { Flags } from "./args.ts";
import type { CaptureContext, Capture, HandlerArgs, HandlerResult } from "./types.ts";

// --- pure: status parse/derive functions (T4, spec §5.2) ----------------------
//
// `status` never shells out itself in these functions -- they take already-
// captured text (recorded fixtures in the gate, the capture edge's output for
// real use) and derive the field. Two functions below (`readSeamFile`,
// `computeExpectedBundleSha`) do read a LOCAL file directly (the seam path /
// the just-built bundle path, both given by flag) -- that is ordinary,
// deterministic file I/O, not a device capture, so it stays here and is
// exercised on real fixture files in the gate; only shelling to adb/simctl
// (or reading something off the DEVICE) goes through the injectable
// `capture` object below and is never run in the gate (spec §7).

/** How recently a pid must have started to be considered still restarting
 * (spec §5.2: "pid changed within the last N seconds, or no pid yet"). This
 * tool is a stateless one-shot command with no memory of a previous
 * invocation, so "changed" is read as "this pid's own observed age is under
 * the window" -- honest because it is a direct observation (the process's own
 * elapsed time), never a guess about a prior pid it never saw. Chosen to
 * comfortably exceed the adb/simctl round-trip latency (~1-2s) while still
 * catching a just-launched app before its JS thread has stabilised. */
export const RESTARTING_WINDOW_SECONDS = 10;

/** Parse a `ps`-style elapsed-time field: bare seconds, `MM:SS`, `HH:MM:SS`,
 * or `DD-HH:MM:SS` (the two families `adb shell ps -o ETIME` / BSD `ps -o
 * etime=` both produce, module the leading `DD-`). Returns seconds, or `null`
 * if unparseable. */
export function parseEtime(str: unknown): number | null {
  if (str == null) return null;
  const s = String(str).trim();
  const m = s.match(/^(?:(\d+)-)?(?:(\d+):)?(?:(\d+):)?(\d+)$/);
  if (!m) return null;
  const [, days, a, b, c] = m;
  let hours = 0, minutes = 0;
  const seconds = Number(c);
  if (a !== undefined && b !== undefined) { hours = Number(a); minutes = Number(b); }
  else if (a !== undefined) { minutes = Number(a); }
  const dayPart = days !== undefined ? Number(days) : 0;
  if (days !== undefined && (a === undefined || b === undefined)) return null; // DD-HH:MM:SS only
  return dayPart * 86400 + hours * 3600 + minutes * 60 + seconds;
}

export interface ProcessInfo {
  pid: number | null;
  etimeSeconds: number | null;
}

/** Parse one recorded "PID ETIME NAME" process line (the capture edge already
 * filters to the target app's single line) into `{pid, etimeSeconds}`. Blank
 * or unparseable text -> both `null` (no process found -- never a guess). */
export function parseProcessInfo(text: string | null | undefined): ProcessInfo {
  const line = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return { pid: null, etimeSeconds: null };
  const m = line.match(/^(\d+)\s+(\S+)\s+(.*)$/);
  if (!m) return { pid: null, etimeSeconds: null };
  const pid = Number(m[1]);
  const etimeSeconds = parseEtime(m[2]);
  if (!Number.isFinite(pid) || etimeSeconds === null) return { pid: null, etimeSeconds: null };
  return { pid, etimeSeconds };
}

export interface LockInfo {
  locked: boolean | null;
  lockedSource: string;
}

/** Parse recorded `adb shell dumpsys window` text for the device lock state.
 * `mDreamingLockscreen=true|false` is the field used (taken from dumpsys output). `null` text (nothing captured, e.g. iOS has no
 * lock-capture wired) or no matching line -> `null` + a distinct source for
 * each case (never guessed). */
export function parseLockInfo(text: string | null | undefined): LockInfo {
  if (text == null) return { locked: null, lockedSource: "lock-not-captured" };
  const m = String(text).match(/mDreamingLockscreen=(true|false)/);
  if (!m) return { locked: null, lockedSource: "lock-state-not-found" };
  return { locked: m[1] === "true", lockedSource: "dumpsys-window-mDreamingLockscreen" };
}

export interface Sha256Result {
  sha: string | null;
  shaSource: string;
}

/** Parse recorded `sha256sum`/`shasum -a 256` output (`<hex>  <path>`) into
 * the hex sha. */
export function parseSha256sumOutput(text: string | null | undefined): Sha256Result {
  if (text == null) return { sha: null, shaSource: "sha-not-captured" };
  const m = String(text).match(/\b([0-9a-fA-F]{64})\b/);
  if (!m) return { sha: null, shaSource: "sha256sum-output-unparseable" };
  return { sha: (m[1] as string).toLowerCase(), shaSource: "sha256sum-output" };
}

export interface SeamFields {
  mode: string | null;
  modeSource: string;
  seed: string | null;
  seedSource: string;
  env: string | null;
  envSource: string;
}

export function parseSeamFile(text: string | null | undefined): SeamFields {
  if (text == null) {
    return {
      mode: null, modeSource: "seam-file-unparseable",
      seed: null, seedSource: "seam-file-unparseable",
      env: null, envSource: "seam-file-unparseable",
    };
  }
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return {
      mode: null, modeSource: "seam-file-unparseable",
      seed: null, seedSource: "seam-file-unparseable",
      env: null, envSource: "seam-file-unparseable",
    };
  }
  const field = (key: string): { value: string | null; source: string } => {
    const val = obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined;
    return val != null
      ? { value: String(val), source: "seam-file" }
      : { value: null, source: "seam-file-missing-field" };
  };
  const mode = field("mode");
  const seed = field("seed");
  const env = field("env");
  return {
    mode: mode.value, modeSource: mode.source,
    seed: seed.value, seedSource: seed.source,
    env: env.value, envSource: env.source,
  };
}

/** Read the seam file off disk (a local, deterministic read -- the path
 * itself came from `--seam`/`HBC2JS_DEVICE_SEAM`) and parse it. No path ->
 * all three `null` + `seam-file-absent`. */
export function readSeamFile(seamPath: string | null | undefined): SeamFields {
  if (!seamPath) {
    return {
      mode: null, modeSource: "seam-file-absent",
      seed: null, seedSource: "seam-file-absent",
      env: null, envSource: "seam-file-absent",
    };
  }
  let text: string;
  try {
    text = readFileSync(seamPath, "utf8");
  } catch {
    return {
      mode: null, modeSource: "seam-file-absent",
      seed: null, seedSource: "seam-file-absent",
      env: null, envSource: "seam-file-absent",
    };
  }
  return parseSeamFile(text);
}

export interface DeriveRestartingResult {
  restarting: boolean | null;
  restartingSource: string;
}

/** Derive `restarting` from a directly-observed pid + its own elapsed age
 * (spec §5.2). No pid -> `true` ("no pid yet"). A pid whose age could not be
 * observed -> `null` (never a false `false` -- the contract requires never
 * reporting not-restarting when it could not actually observe the pid). */
export function deriveRestarting(pid: number | null, etimeSeconds: number | null, windowSeconds: number = RESTARTING_WINDOW_SECONDS): DeriveRestartingResult {
  if (pid == null) return { restarting: true, restartingSource: "no-pid-yet" };
  if (etimeSeconds == null) return { restarting: null, restartingSource: "etime-unavailable" };
  if (etimeSeconds < windowSeconds) {
    return { restarting: true, restartingSource: `pid-age-${etimeSeconds}s-lt-${windowSeconds}s` };
  }
  return { restarting: false, restartingSource: `pid-stable-${etimeSeconds}s` };
}

/** `startTime` = `nowMs` minus the process's own observed elapsed age, as an
 * ISO string. `etimeSeconds` unavailable -> `null`. `nowMs` is injectable so
 * this is deterministic in a test. */
export function computeStartTime(etimeSeconds: number | null, nowMs: number = Date.now()): string | null {
  if (etimeSeconds == null) return null;
  return new Date(nowMs - etimeSeconds * 1000).toISOString();
}

export interface BundleMatchResult {
  bundleMatches: boolean | null;
  bundleMatchesSource: string;
}

/** `bundleMatches` = `bundleSha === expectedBundleSha`, both required. Either
 * missing -> `null` with a source naming which one. */
export function deriveBundleMatch(bundleSha: string | null, expectedBundleSha: string | null): BundleMatchResult {
  if (bundleSha == null) return { bundleMatches: null, bundleMatchesSource: "no-deployed-sha" };
  if (expectedBundleSha == null) return { bundleMatches: null, bundleMatchesSource: "no-expected-sha" };
  return { bundleMatches: bundleSha === expectedBundleSha, bundleMatchesSource: "compared" };
}

export interface ExpectedBundleShaResult {
  expectedBundleSha: string | null;
  expectedBundleShaSource: string;
}

/** sha256 of the just-built bundle: a LOCAL file read (path from
 * `--expected-bundle`/`HBC2JS_DEVICE_EXPECTED_BUNDLE`), hashed directly --
 * not a device capture, so this runs for real in the gate against a fixture
 * file. */
export function computeExpectedBundleSha(expectedBundlePath: string | null | undefined): ExpectedBundleShaResult {
  if (!expectedBundlePath) {
    return { expectedBundleSha: null, expectedBundleShaSource: "no-expected-bundle-flag" };
  }
  try {
    const buf = readFileSync(expectedBundlePath);
    const sha = createHash("sha256").update(buf).digest("hex");
    return { expectedBundleSha: sha, expectedBundleShaSource: "local-file-sha256" };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { expectedBundleSha: null, expectedBundleShaSource: `expected-bundle-read-failed: ${message}` };
  }
}

/**
 * `status`'s verdict/measurement half (spec §5.2). Pure apart from the
 * injected `capture` object (`lock`/`process`/`deployedBundleSha`), which
 * does all device-shelling I/O; never exercised in the gate with a real
 * device (spec §7). Unlike `shot` (which cannot do anything at all without a
 * `screenshot` function), `status`'s payload is well-defined even when every
 * capture function and every path flag is absent: every field it could not
 * obtain is `null` with a `*Source` sibling naming why, and that full-null
 * report IS the measurement (an "I could observe nothing" status is still
 * informative to the caller, and matches the already-committed
 * `status-restarting.json` fixture's `ok:true` with almost everything null).
 * `status` therefore always returns `ok:true` -- there is no capture shape
 * known where it should refuse outright.
 */
export function handleStatus({ detected, flags, env, capture }: HandlerArgs): HandlerResult {
  const ctx: CaptureContext = {
    platform: detected.platform, serial: detected.serial, udid: detected.udid,
    app: flags.app ?? env.HBC2JS_DEVICE_APP ?? null,
  };

  let locked: boolean | null = null, lockedSource = "not-captured";
  const lockFn = capture.lock;
  if (typeof lockFn === "function") {
    const r = parseLockInfo(lockFn(ctx));
    locked = r.locked; lockedSource = r.lockedSource;
  }

  let pid: number | null = null, pidSource = "not-captured", etimeSeconds: number | null = null;
  const processFn = capture.process;
  if (typeof processFn === "function") {
    const r = parseProcessInfo(processFn(ctx));
    pid = r.pid; etimeSeconds = r.etimeSeconds;
    pidSource = pid == null ? "no-process-found" : "process-list";
  }
  const startTime = pid == null ? null : computeStartTime(etimeSeconds);
  const startTimeSource = pid == null ? "no-pid" : (startTime == null ? "no-etime" : "now-minus-etime");
  const { restarting, restartingSource } = deriveRestarting(pid, etimeSeconds);

  let bundleSha: string | null = null, bundleShaSource = "not-captured";
  const deployedBundleShaFn = capture.deployedBundleSha;
  if (typeof deployedBundleShaFn === "function") {
    const r = parseSha256sumOutput(deployedBundleShaFn(ctx));
    bundleSha = r.sha; bundleShaSource = r.shaSource;
  }
  const expectedBundlePath = flags.expectedBundle ?? env.HBC2JS_DEVICE_EXPECTED_BUNDLE ?? null;
  const expected = computeExpectedBundleSha(expectedBundlePath);
  const match = deriveBundleMatch(bundleSha, expected.expectedBundleSha);

  const seamPath = flags.seam ?? env.HBC2JS_DEVICE_SEAM ?? null;
  const seam = readSeamFile(seamPath);

  return {
    ok: true,
    reason: null,
    payload: {
      locked, lockedSource,
      bundleSha, bundleShaSource,
      expectedBundleSha: expected.expectedBundleSha, expectedBundleShaSource: expected.expectedBundleShaSource,
      bundleMatches: match.bundleMatches, bundleMatchesSource: match.bundleMatchesSource,
      mode: seam.mode, modeSource: seam.modeSource,
      seed: seam.seed, seedSource: seam.seedSource,
      env: seam.env, envSource: seam.envSource,
      pid, pidSource,
      startTime, startTimeSource,
      restarting, restartingSource,
    },
  };
}

export function readStatusForShot(flags: Flags, env: NodeJS.ProcessEnv, capture: Capture): unknown {
  const path = flags.statusJson ?? env.HBC2JS_DEVICE_STATUS_JSON ?? null;
  if (path) {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  }
  const statusFn = capture.status;
  if (typeof statusFn === "function") {
    try {
      return statusFn();
    } catch {
      return null;
    }
  }
  return null;
}
