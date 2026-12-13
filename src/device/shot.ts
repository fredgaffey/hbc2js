// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import { refusalForStatus } from "./contract.ts";
import type { DetectedPlatform } from "./detect.ts";
import { decodePng, encodePng, downscale } from "./png.ts";
import type { Frame } from "./png.ts";
import { classifyFrame } from "./classify.ts";
import { readStatusForShot } from "./status.ts";
import type { TextResult, Capture, HandlerArgs, HandlerResult } from "./types.ts";
import { blockingSleepMs } from "./capture.ts";

// --- shot (T3b) ----------------------------------------------------------------

/**
 * `shot`'s verdict/measurement half (spec §5.1). Pure apart from the injected
 * `capture` object, which does all filesystem/process I/O; never exercised in
 * the gate with a real device (spec §7). A `capture` lacking a `screenshot`
 * function cannot take a shot at all — reported as not-implemented-for-this-
 * capture, same shape as the pre-implementation skeleton stub, never a faked
 * measurement.
 */
export function handleShot({ detected, flags, env, capture }: HandlerArgs): HandlerResult {
  if (typeof capture.screenshot !== "function") {
    return {
      ok: false,
      reason: "shot: not implemented for this capture (no screenshot capability provided; " +
        "spec docs/specs/30-device.md impl item T3b)",
      payload: {},
    };
  }

  const status = readStatusForShot(flags, env, capture);
  const refusal = refusalForStatus(status);
  if (refusal.refuse) {
    return { ok: false, reason: refusal.reason, payload: {} };
  }

  return captureFrame(detected, capture);
}

/**
 * The one-frame capture -> decode -> classify -> thumbnail -> text half of
 * `shot`, factored out of `handleShot` (H7) so `handleBurstShot` can call it
 * once per frame without re-running the refusal gate (which the burst runs
 * ONCE, up front -- see its own doc comment for why).
 */
export function captureFrame(detected: DetectedPlatform, capture: Capture): HandlerResult {
  const shotCapture = (capture.screenshot as NonNullable<Capture["screenshot"]>)({ platform: detected.platform, serial: detected.serial, udid: detected.udid });
  if (!shotCapture || !shotCapture.buffer) {
    return {
      ok: false,
      reason: "capture failed: no frame produced (screencap/simctl screenshot returned nothing)",
      payload: {},
    };
  }

  let frame: Frame;
  try {
    frame = decodePng(shotCapture.buffer);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: `capture failed: could not decode PNG (${message})`, payload: {} };
  }

  const { verdict, entropy } = classifyFrame(frame);

  let capturePath: string | null = shotCapture.capturePath ?? null;
  let capturePathSource: string | null = capturePath ? (shotCapture.capturePathSource ?? "capture") : null;
  const saveCaptureFn = capture.saveCapture;
  if (!capturePath && typeof saveCaptureFn === "function") {
    try {
      const saved = saveCaptureFn(shotCapture.buffer);
      if (saved) {
        capturePath = saved;
        capturePathSource = shotCapture.capturePathSource ?? "saved-capture";
      }
    } catch {
      // fall through: capturePath stays null
    }
  }
  if (!capturePath) capturePathSource = "not-saved";

  let thumb: string | null = null;
  let thumbSource = "no-thumb-sink";
  const saveThumbFn = capture.saveThumb;
  if (typeof saveThumbFn === "function") {
    try {
      const small = downscale(frame, 160);
      const png = encodePng(small.width, small.height, small.pixels);
      const saved = saveThumbFn(png);
      thumb = saved ?? null;
      thumbSource = thumb ? "downscaled-160w" : "save-failed";
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      thumbSource = `thumb-failed: ${message}`;
    }
  }

  const textFn = capture.text;
  const textResult: TextResult = typeof textFn === "function"
    ? textFn({ platform: detected.platform, serial: detected.serial, udid: detected.udid })
    : { text: null, textSource: "no-text-capture" };

  return {
    ok: true,
    reason: null,
    payload: {
      verdict,
      verdictSource: "frame-classification",
      entropy,
      entropySource: "frame-luminance-histogram",
      text: textResult.text ?? null,
      textSource: textResult.textSource ?? "unknown",
      thumb,
      thumbSource,
      capturePath,
      capturePathSource,
    },
  };
}

export function handleBurstShot({ detected, flags, env, capture }: HandlerArgs): HandlerResult {
  if (typeof capture.screenshot !== "function") {
    return {
      ok: false,
      reason: "shot: not implemented for this capture (no screenshot capability provided; " +
        "spec docs/specs/30-device.md impl item T3b)",
      payload: {},
    };
  }

  const status = readStatusForShot(flags, env, capture);
  const refusal = refusalForStatus(status);
  if (refusal.refuse) {
    return { ok: false, reason: refusal.reason, payload: {} };
  }

  const burst = flags.burst ?? 1;
  const intervalMs = flags.interval ?? 0;
  const now = capture.now ?? (() => Date.now());
  const sleep = capture.sleep ?? blockingSleepMs;

  const frames: Record<string, unknown>[] = [];
  let previousStart: number | null = null;
  for (let i = 0; i < burst; i++) {
    const frameStart = now();
    const elapsedMs = previousStart === null ? null : frameStart - previousStart;
    previousStart = frameStart;

    let frameResult: HandlerResult;
    try {
      frameResult = captureFrame(detected, capture);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      frameResult = { ok: false, reason: `capture failed: frame ${i} threw (${message})`, payload: {} };
    }

    frames.push({
      index: i,
      ok: frameResult.ok,
      reason: frameResult.reason,
      elapsedMs,
      elapsedMsSource: i === 0 ? "first-frame" : "measured-frame-start-to-frame-start",
      requestedIntervalMs: intervalMs,
      drifted: elapsedMs !== null && elapsedMs > intervalMs,
      ...frameResult.payload,
    });

    if (i < burst - 1) {
      const captureElapsedMs = now() - frameStart;
      const sleepFor = Math.max(0, intervalMs - captureElapsedMs);
      sleep(sleepFor);
    }
  }

  return {
    ok: true,
    reason: null,
    payload: { burst, intervalMs, frames },
  };
}
