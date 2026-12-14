// Text redaction for crawl reports and saved artifacts (spec-ui-crawler §6.2, F3).
//
// Text values are compared in memory on both sides; anything written out shows every string
// longer than 3 characters as `str#<first 8 hex of sha256(utf-8)>:<length>`, so a wrong text is
// still visible as a hash mismatch while no app text reaches a file that could be committed.
// Length is the JS string length (UTF-16 code units). Object keys are prop / field names, not app
// text, and are kept. Secrets get neither hash nor length: callers drop them before this step.
import { createHash } from "node:crypto";

/** Strings of at least this many UTF-16 code units are redacted. */
export const REDACT_MIN_LEN = 4;

export function redactString(s: string): string {
  if (s.length < REDACT_MIN_LEN) return s;
  return `str#${createHash("sha256").update(s, "utf8").digest("hex").slice(0, 8)}:${s.length}`;
}

/** Deep copy of a JSON-like value with every long string value redacted. Never mutates the input. */
export function redactText<T>(value: T): T {
  return walk(value, 0) as T;
}

function walk(v: unknown, depth: number): unknown {
  if (typeof v === "string") return redactString(v);
  if (v === null || typeof v !== "object") return v;
  if (depth > 256) throw new Error("redactText: value nested deeper than 256 levels");
  if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = walk(x, depth + 1);
  return out;
}
