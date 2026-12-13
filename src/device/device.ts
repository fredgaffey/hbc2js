// Subcommand dispatch, platform detection, the JSON envelope, the exit-code
// contract and the restart-refusal predicate, plus the three subcommands'
// verdict/measurement halves (shot/status/time).
//
// Everything a test or a caller needs is a PURE function: text/bytes in, a
// plain object out. The capture half (shelling to adb/simctl) is the only
// impure edge and is NEVER exercised in the gate (spec §7). App identity
// (Android package / iOS bundle id / device serial) comes ONLY from flags or
// env, never hard-coded — this tool ships in this repo precisely so it never
// couples to any one app.

import { pathToFileURL } from "node:url";
import { SUBCOMMANDS, makeEnvelope } from "./contract.ts";
import type { Envelope } from "./contract.ts";
import { USAGE, parseArgs } from "./args.ts";
import { detectPlatform } from "./detect.ts";
import { handleStatus } from "./status.ts";
import type { Capture } from "./types.ts";
import { defaultCapture } from "./capture.ts";
import { handleShot, handleBurstShot } from "./shot.ts";
import { handleTime } from "./time.ts";

// Public API re-exports (names moved to the modules above).
export { SCHEMA, SUBCOMMANDS, refusalForStatus, makeEnvelope } from "./contract.ts";
export type { Subcommand, RefusalResult, Envelope, EnvelopeInput } from "./contract.ts";
export { parseAdbDevices, parseSimctlDevices, detectAndroidSerial, detectIosUdid, detectPlatform } from "./detect.ts";
export type { Platform, AdbDeviceRow, SimctlDeviceRow, DetectAndroidSerialResult, DetectIosUdidResult, DetectPlatformOptions, DetectedPlatform } from "./detect.ts";
export { parseArgs } from "./args.ts";
export type { Flags, ParsedArgs } from "./args.ts";
export { decodePng, encodePng, downscale } from "./png.ts";
export type { Frame } from "./png.ts";
export { SHOT_THRESHOLDS, classifyFrame } from "./classify.ts";
export type { ShotThresholds, Verdict, ClassifyFrameResult } from "./classify.ts";
export { RESTARTING_WINDOW_SECONDS, parseEtime, parseProcessInfo, parseLockInfo, parseSha256sumOutput, parseSeamFile, readSeamFile, deriveRestarting, computeStartTime, deriveBundleMatch, computeExpectedBundleSha, handleStatus } from "./status.ts";
export type { ProcessInfo, LockInfo, Sha256Result, SeamFields, DeriveRestartingResult, BundleMatchResult, ExpectedBundleShaResult } from "./status.ts";
export type { CaptureContext, ScreenshotResult, TextResult, Capture, HandlerArgs, HandlerResult } from "./types.ts";
export { handleShot, handleBurstShot } from "./shot.ts";
export { TIMING_MARKER_NAMES, DEFAULT_TIME_RUNS, parseTimingMarkers, medianOf, spreadOf, aggregateTimingRuns, handleTime } from "./time.ts";
export type { TimingMarkers, AggregatedTiming } from "./time.ts";

// --- main ---------------------------------------------------------------------

interface RunOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function emit(envelope: Envelope, json: boolean, exitCode: number): RunOutput {
  const stdout = json
    ? JSON.stringify(envelope) + "\n"
    : `device ${envelope.subcommand}: platform=${envelope.platform ?? "unknown"} ok=${envelope.ok}` +
      (envelope.reason ? ` reason=${envelope.reason}` : "") + "\n";
  return { exitCode, stdout, stderr: "" };
}

export interface MainOptions {
  env?: NodeJS.ProcessEnv;
  capture?: Capture;
}

/**
 * Run the device tool. Returns `{exitCode, stdout, stderr}` rather than
 * writing/exiting, so it is fully testable offline; the CLI wrapper
 * (`src/cli.ts`) does the real I/O. `capture` is injectable so a test can
 * feed recorded device text without adb.
 */
export function main(argv: readonly string[], opts: MainOptions = {}): RunOutput {
  const env = opts.env ?? process.env;
  const { subcommand, flags, errors } = parseArgs(argv);
  const capture = opts.capture ?? defaultCapture(flags, env);

  if (flags.help || subcommand === "help") {
    return { exitCode: 0, stdout: USAGE + "\n", stderr: "" };
  }
  if (errors.length > 0) {
    return { exitCode: 2, stdout: "", stderr: errors.join("\n") + "\n\n" + USAGE + "\n" };
  }
  if (subcommand === null) {
    return { exitCode: 2, stdout: "", stderr: "hbc2js device: no subcommand\n\n" + USAGE + "\n" };
  }
  if (!SUBCOMMANDS.includes(subcommand)) {
    return { exitCode: 2, stdout: "", stderr: `hbc2js device: unknown subcommand '${subcommand}'\n\n` + USAGE + "\n" };
  }

  const serial = flags.serial ?? env.HBC2JS_DEVICE_SERIAL ?? null;
  const udid = flags.udid ?? env.HBC2JS_DEVICE_UDID ?? null;
  const platform = flags.platform ?? env.HBC2JS_DEVICE_PLATFORM ?? null;

  const detected = detectPlatform({
    platform, serial, udid,
    adbDevicesText: serial ? null : capture.adbDevices(),
    simctlListText: udid ? null : capture.simctlList(),
  });

  if (subcommand === "shot") {
    const result = (flags.burst != null)
      ? handleBurstShot({ detected, flags, env, capture })
      : handleShot({ detected, flags, env, capture });
    const envelope = makeEnvelope({
      subcommand,
      platform: detected.platform,
      platformSource: detected.platformSource,
      ok: result.ok,
      reason: result.reason,
      payload: result.payload,
    });
    // Burst's human-mode output is "N verdict lines from one command" (H7's
    // done criterion) -- one line per frame -- rather than the generic
    // single-line summary every other subcommand's human mode uses; `--json`
    // still emits the one envelope object, `frames` array included.
    if (flags.burst != null && result.ok && !flags.json) {
      const frames = (result.payload.frames as Array<Record<string, unknown>>) ?? [];
      const lines = frames.map((f) => {
        if (!f.ok) return `frame ${f.index}: FAILED reason=${f.reason}`;
        const elapsed = f.elapsedMs === null ? "n/a" : `${f.elapsedMs}ms`;
        const drift = f.drifted ? " DRIFT(requested " + f.requestedIntervalMs + "ms)" : "";
        return `frame ${f.index}: verdict=${f.verdict} elapsedMs=${elapsed}${drift} thumb=${f.thumb ?? "none"}`;
      });
      const header = `device shot --burst ${result.payload.burst}: platform=${detected.platform ?? "unknown"} ok=true\n`;
      return { exitCode: 0, stdout: header + lines.join("\n") + "\n", stderr: "" };
    }
    return emit(envelope, flags.json, result.ok ? 0 : 2);
  }

  if (subcommand === "status") {
    const result = handleStatus({ detected, flags, env, capture });
    const envelope = makeEnvelope({
      subcommand,
      platform: detected.platform,
      platformSource: detected.platformSource,
      ok: result.ok,
      reason: result.reason,
      payload: result.payload,
    });
    return emit(envelope, flags.json, result.ok ? 0 : 2);
  }

  if (subcommand === "time") {
    const result = handleTime({ detected, flags, env, capture });
    const envelope = makeEnvelope({
      subcommand,
      platform: detected.platform,
      platformSource: detected.platformSource,
      ok: result.ok,
      reason: result.reason,
      payload: result.payload,
    });
    return emit(envelope, flags.json, result.ok ? 0 : 2);
  }

  const envelope = makeEnvelope({
    subcommand,
    platform: detected.platform,
    platformSource: detected.platformSource,
    ok: false,
    reason: `${subcommand}: not implemented yet in the device tool ` +
      `(spec docs/specs/30-device.md)`,
  });
  return emit(envelope, flags.json, 2);
}

// --- script entry -------------------------------------------------------------

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { exitCode, stdout, stderr } = main(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exit(exitCode);
}
