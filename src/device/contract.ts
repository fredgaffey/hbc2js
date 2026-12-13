// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import type { Platform } from "./detect.ts";

export const SCHEMA = "device/1";
export type Subcommand = "shot" | "status" | "time";
export const SUBCOMMANDS: readonly string[] = ["shot", "status", "time"];
// --- pure: restart-refusal predicate ------------------------------------------

export interface RefusalResult {
  refuse: boolean;
  reason: string | null;
}

/**
 * Shared predicate `shot` and `time` gate on before capturing: a frame or a
 * marker taken while the app is restarting reads the PREVIOUS process. Refuses
 * when the status says restarting, or when the status is missing/unusable.
 */
export function refusalForStatus(status: unknown): RefusalResult {
  if (!status || typeof status !== "object") {
    return { refuse: true, reason: "status unavailable: cannot confirm the app is not restarting" };
  }
  const s = status as Record<string, unknown>;
  if (s.restarting === true) {
    const pid = s.pid == null ? "none" : s.pid;
    return { refuse: true, reason: `app is restarting (pid ${String(pid)}); a capture now would read the previous process` };
  }
  return { refuse: false, reason: null };
}

// --- pure: JSON envelope ------------------------------------------------------

export interface Envelope {
  schema: string;
  tool: string;
  subcommand: string;
  platform: Platform | null;
  platformSource: string;
  ok: boolean;
  reason: string | null;
  [key: string]: unknown;
}

export interface EnvelopeInput {
  subcommand: string;
  platform?: Platform | null;
  platformSource?: string;
  ok: boolean;
  reason?: string | null;
  payload?: Record<string, unknown>;
}

/** Build the shared subcommand envelope (spec §4). Payload merges on top. */
export function makeEnvelope({ subcommand, platform = null, platformSource = "unknown", ok, reason = null, payload = {} }: EnvelopeInput): Envelope {
  return { schema: SCHEMA, tool: "device", subcommand, platform, platformSource, ok, reason, ...payload };
}
