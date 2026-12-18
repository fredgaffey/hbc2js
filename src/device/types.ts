// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import type { Flags } from "./args.ts";
import type { Platform, DetectedPlatform } from "./detect.ts";

// --- shared handler/capture types ----------------------------------------------

export interface CaptureContext {
  platform: Platform | null;
  serial: string | null;
  udid: string | null;
  app?: string | null;
}

export interface ScreenshotResult {
  buffer: Buffer;
  capturePath?: string;
  capturePathSource?: string;
}

export interface TextResult {
  text: string | null;
  textSource: string;
}

/** The one impure edge: everything here shells out to adb/simctl or touches
 * the filesystem/device. Injectable so every test can feed recorded text
 * with no device attached (spec §7). `adbDevices`/`simctlList` are always
 * called by `main()`; everything else is optional and feature-tested with a
 * `typeof capture.x === "function"` guard. */
export interface Capture {
  adbDevices: () => string | null;
  simctlList: () => string | null;
  screenshot?: (ctx: CaptureContext) => ScreenshotResult | null;
  text?: (ctx: CaptureContext) => TextResult;
  saveCapture?: (buf: Buffer) => string | null;
  saveThumb?: (buf: Buffer) => string | null;
  lock?: (ctx: CaptureContext) => string | null;
  process?: (ctx: CaptureContext) => string | null;
  deployedBundleSha?: (ctx: CaptureContext) => string | null;
  coldLaunchRuns?: (runs: number, ctx: CaptureContext) => string[];
  status?: () => unknown;
  // H7 (`shot --burst`): injectable clock + blocking sleep so burst timing is
  // testable off a fake counter, never real wall-clock (spec's own "never
  // exercised in the gate with a real device" convention extends to time
  // itself here). Defaults: `Date.now`, and a real blocking sleep.
  now?: () => number;
  sleep?: (ms: number) => void;
}

export interface HandlerArgs {
  detected: DetectedPlatform;
  flags: Flags;
  env: NodeJS.ProcessEnv;
  capture: Capture;
}

export interface HandlerResult {
  ok: boolean;
  reason: string | null;
  payload: Record<string, unknown>;
}
