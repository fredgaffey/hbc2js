// Instrumentation self-check (crawler build plan T20; spec-ui-crawler §5.4 check 1, AT-14).
//
// A sequence crawled on the spliced (instrumented) original is replayed on the uninstrumented
// original, and the two traces are compared with the §6.2 comparison (diff.ts). Any difference means
// the counters were observable (Function.prototype.toString in source mode, stack columns, ...):
// `instrumentation-leak`, and the sequence is INCONCLUSIVE, never a pass. The instrumented side's
// `crawl.cov` record (the counter dump) is not app behaviour; the normaliser does not compare it.
import { diffSequence } from "./diff.ts";
import type { SequenceInput, SequenceResult } from "./diff.ts";
import type { CrawlRecord } from "./normalise.ts";
import type { CrawlAction, Divergence } from "./schema.ts";
import type { Arch } from "./shared/tree.js";

export interface SelfCheckInput {
  id: string;
  arch: Arch;
  actions: readonly CrawlAction[];
  /** the uninstrumented original's trace; null = no run */
  original: readonly CrawlRecord[] | null;
  /** the instrumented crawl's trace (its crawl.cov is ignored); null = no run */
  instrumented: readonly CrawlRecord[] | null;
}

export interface SelfCheckResult {
  /** unchecked: one side has no complete comparison (no run, boot throw, cap hit) */
  status: "clean" | "instrumentation-leak" | "unchecked";
  divergence: Divergence | null;
  /** the sequence as the self-check leaves it: INCONCLUSIVE `instrumentation-leak` on a leak */
  result: SequenceResult;
}

export function selfCheck(i: SelfCheckInput): SelfCheckResult {
  if (i.original !== null && i.original.some((r) => r.k === "crawl.cov")) {
    throw new Error("self-check: the original trace carries crawl.cov; it must be the uninstrumented run");
  }
  // the instrumented side's crawl.cov needs no stripping: T07's normaliser never compares it
  const b = i.instrumented;
  const cmp = diffSequence({ id: i.id, arch: i.arch, actions: i.actions, a: i.original, b });
  if (cmp.verdict === "DIVERGENT") {
    const result = diffSequence({ id: i.id, arch: i.arch, actions: i.actions, a: i.original, b, reason: "instrumentation-leak" });
    return { status: "instrumentation-leak", divergence: cmp.divergence, result };
  }
  return { status: cmp.verdict === "EQUIVALENT" ? "clean" : "unchecked", divergence: null, result: cmp };
}

/** The verdict input with the self-check applied: a leak sets `instrumentation-leak` unless an
 *  earlier reason is already there; otherwise the input is returned unchanged. */
export function withSelfCheck(input: SequenceInput, check: SelfCheckResult): SequenceInput {
  if (check.status !== "instrumentation-leak" || input.reason !== undefined) return input;
  return { ...input, reason: "instrumentation-leak" };
}
