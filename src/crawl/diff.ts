// Crawl segment diff and verdict rollup (crawler build plan T07; spec-ui-crawler §6.2).
//
// Per sequence: normalise both traces (normalise.ts), walk the segments in order and, inside a
// segment, the streams in STREAM_ORDER (target, error, ui, native, network, log): the first hard
// mismatch is the divergence, reported with the action index / kind / selector of the segment, both
// records and a ±3 record context of that stream. Soft `log-text` differences are listed and never
// flip the verdict. Every string longer than 3 characters in a reported record is redacted
// (`str#<sha8>:<len>`) except structural fields (op, viewName, fn, error name, ...), which carry no
// app text.
//
// Precedence: a caller reason (nondeterministic-prefix, instrumentation-leak, ...) > a missing trace
// (no-vm) > A threw at boot (boot-throw) > a hard divergence in a segment both sides completed
// (DIVERGENT) > a truncated trace (cap-hit) > EQUIVALENT.
import {
  rollupVerdict, type CrawlAction, type Divergence, type EquivCrawl, type Json, type SEQUENCE_FLAGS,
  type INCONCLUSIVE_REASONS, type Selector,
} from "./schema.ts";
import { canonicalJson, normaliseTrace, STREAM_ORDER, type CrawlRecord, type Segment } from "./normalise.ts";
import { redactString } from "./redact-text.ts";
import type { Arch } from "./shared/tree.js";

export type SequenceResult = EquivCrawl["sequences"][number];
type Reason = (typeof INCONCLUSIVE_REASONS)[number];
type Flag = (typeof SEQUENCE_FLAGS)[number];
const FLAG_ORDER: readonly Flag[] = ["stub-gap-suspect", "nondeterministic-input-source"];

export interface SequenceInput {
  id: string;
  arch: Arch;
  actions: readonly CrawlAction[];
  /** side A (original) / B (rebuilt) trace records; null = no trace (no VM run) */
  a: readonly CrawlRecord[] | null;
  b: readonly CrawlRecord[] | null;
  /** set by the episode runner / self-check (nondeterministic-prefix, instrumentation-leak, ...) */
  reason?: Reason;
  flags?: readonly Flag[];
}

export const CONTEXT = 3;
/** Keys whose string values are structure, not app text: never redacted. */
const STRUCTURAL = new Set(["op", "viewName", "fn", "name", "level", "method", "responseType", "status", "tree", "bodySha256"]);

export function redactRecord(v: Json, key: string | null = null): Json {
  if (typeof v === "string") return key !== null && STRUCTURAL.has(key) ? v : redactString(v);
  if (Array.isArray(v)) return v.map((x) => redactRecord(x, null));
  if (v !== null && typeof v === "object") {
    const out: Record<string, Json> = {};
    for (const [k, x] of Object.entries(v)) out[k] = redactRecord(x, k);
    return out;
  }
  return v;
}

const same = (x: unknown, y: unknown): boolean => canonicalJson(x) === canonicalJson(y);
const firstDiff = (a: readonly Json[], b: readonly Json[]): number => {
  const n = Math.max(a.length, b.length);
  for (let j = 0; j < n; j++) if (j >= a.length || j >= b.length || !same(a[j], b[j])) return j;
  return -1;
};
const window = (xs: readonly Json[], j: number): Json[] =>
  xs.slice(Math.max(0, j - CONTEXT), j + CONTEXT + 1).map((x) => redactRecord(x));
const at = (xs: readonly Json[], j: number): Json => (j < xs.length ? redactRecord(xs[j]!) : null);
const counts = (xs: readonly Json[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const x of xs) {
    const k = String((x as { level?: unknown }).level);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

type Found = Pick<Divergence, "stream" | "kind" | "a" | "b" | "context">;

function diffStream(stream: (typeof STREAM_ORDER)[number], sa: Segment, sb: Segment): Found | null {
  const xa = sa[stream];
  const xb = sb[stream];
  if (stream === "log") {
    const ca = counts(xa);
    const cb = counts(xb);
    if (same(ca, cb)) return null;
    const j = Math.max(0, firstDiff(xa, xb));
    return { stream, kind: "log-level", a: ca, b: cb, context: { a: window(xa, j), b: window(xb, j) } };
  }
  const j = firstDiff(xa, xb);
  if (j < 0) return null;
  const ctx = { a: window(xa, j), b: window(xb, j) };
  const ra = at(xa, j);
  const rb = at(xb, j);
  switch (stream) {
    case "target": {
      const st = (r: Json): unknown => (r !== null && typeof r === "object" ? (r as { status?: unknown }).status : null);
      const kind = st(rb) === "ambiguous" || st(ra) === "ambiguous" ? "target-ambiguous" : "target-unresolved";
      return { stream, kind, a: ra, b: rb, context: ctx };
    }
    case "error":
      return { stream, kind: "error", a: ra, b: rb, context: ctx };
    case "ui": {
      const isTree = (r: Json): boolean => r !== null && typeof r === "object" && "tree" in r;
      return { stream, kind: isTree(ra) || (ra === null && isTree(rb)) ? "ui-tree" : "ui-op", a: ra, b: rb, context: ctx };
    }
    case "native":
      return { stream, kind: "native-call", a: ra, b: rb, context: ctx };
    case "network": {
      // request order counts: B skipping A's request j is "missing", B inserting one is "extra"
      let kind: Divergence["kind"] = "network-request-differs";
      if (j >= xb.length) kind = "network-request-missing";
      else if (j >= xa.length) kind = "network-request-extra";
      else if (j + 1 < xa.length && same(xa[j + 1], xb[j])) kind = "network-request-missing";
      else if (j + 1 < xb.length && same(xa[j], xb[j + 1])) kind = "network-request-extra";
      return { stream, kind, a: ra, b: rb, context: ctx };
    }
  }
}

function diffSegment(sa: Segment, sb: Segment): Found | null {
  for (const s of STREAM_ORDER) {
    const f = diffStream(s, sa, sb);
    if (f) return f;
  }
  return null;
}

const blank = (index: number): Segment => ({
  index, actionIndex: index === 0 ? null : index - 1,
  target: [], error: [], ui: [], native: [], network: [], log: [], logText: [], fatal: false,
});

export function diffSequence(input: SequenceInput): SequenceResult {
  const flags = new Set<Flag>(input.flags ?? []);
  const result = (verdict: SequenceResult["verdict"], reason: Reason | null, divergence: Divergence | null,
    soft: SequenceResult["soft"]): SequenceResult =>
    ({ id: input.id, verdict, reason, flags: FLAG_ORDER.filter((f) => flags.has(f)), divergence, soft });

  if (input.reason) return result("INCONCLUSIVE", input.reason, null, []);
  if (input.a === null || input.b === null) return result("INCONCLUSIVE", "no-vm", null, []);
  const A = normaliseTrace(input.a, input.arch);
  const B = normaliseTrace(input.b, input.arch);
  if (A.segments.some((s) => s.index > 0 && s.fatal)) flags.add("stub-gap-suspect");
  if (A.bootThrow) return result("INCONCLUSIVE", "boot-throw", null, []);

  // a truncated side's last segment is still in progress: compare only segments both sides completed
  const done = (t: typeof A): number => t.segments.length - (t.complete ? 0 : 1);
  const n = A.complete && B.complete ? Math.max(A.segments.length, B.segments.length) : Math.min(done(A), done(B));
  const soft: SequenceResult["soft"] = [];
  for (let k = 0; k < n; k++) {
    const sa = A.segments[k] ?? blank(k);
    const sb = B.segments[k] ?? blank(k);
    let found = diffSegment(sa, sb);
    if (!found && (!A.segments[k] || !B.segments[k])) {
      // an action dispatched on one side only (no target record to say why)
      const ev = (s: Segment | undefined): Json => (s ? { event: k - 1 } : null);
      found = { stream: "target", kind: "target-unresolved", a: ev(A.segments[k]), b: ev(B.segments[k]), context: { a: [], b: [] } };
    }
    if (!same(sa.logText, sb.logText)) {
      const red = (xs: (string | null)[]): Json => xs.map((x) => (x === null ? null : redactString(x)));
      soft.push({ segment: k, kind: "log-text", a: red(sa.logText), b: red(sb.logText) });
    }
    if (found) {
      const ai = k === 0 ? null : k - 1;
      const act = ai === null ? undefined : input.actions[ai];
      const sel: Selector | null = act && act.kind !== "back" ? act.sel : null;
      return result("DIVERGENT", null, {
        segment: k, actionIndex: ai, actionKind: act ? act.kind : null, sel, ...found,
      }, soft);
    }
  }
  if (!A.complete || !B.complete) return result("INCONCLUSIVE", "cap-hit", null, soft);
  return result("EQUIVALENT", null, null, soft);
}

export function buildEquivCrawl(o: {
  crawlSha256: string; originalSha256: string; rebuiltSha256: string; sequences: SequenceResult[];
}): EquivCrawl {
  return {
    schema: "equiv-crawl/1",
    verdict: rollupVerdict(o.sequences.map((s) => s.verdict)),
    crawlSha256: o.crawlSha256,
    original: { sha256: o.originalSha256 },
    rebuilt: { sha256: o.rebuiltSha256 },
    sequences: o.sequences,
  };
}
