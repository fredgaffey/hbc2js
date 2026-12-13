// Pure helpers for the counted-work gate (docs/PERF-TESTS.md "counted-work
// gate"): compare a run's counters with tests/golden/pass-work-baseline.json,
// and plan a re-pin under the one-way ratchet rules.
/** The ratchet's tolerance: a constant in code, never read from the pinned file. */
export const TOLERANCE = 1.1;

export interface PassWorkCounts {
  readonly stage: "A" | "B";
  readonly rounds: number;
  readonly matches: number;
  readonly visits: number;
}
export interface RunCounts {
  readonly counters: Readonly<Record<string, number>>;
  readonly byPass: Readonly<Record<string, PassWorkCounts>>;
}
export interface HistoryRow {
  readonly date: string;
  readonly sha: string;
  readonly key: string;
  readonly old: number | null;
  readonly new: number | null;
  readonly kind: "rise" | "add" | "drop";
  readonly reason?: string;
}
export interface WorkBaseline extends RunCounts {
  readonly fixture: string;
  readonly options: string;
  readonly treeHash: string;
  readonly tolerance: number;
  readonly history: readonly HistoryRow[];
}

/** Flat `key -> value` view: counters as-is, `byPass.<name>.<rounds|matches|visits>` (the `stage` tag is not a counter). */
export function flatten(r: RunCounts): Map<string, number> {
  const m = new Map<string, number>();
  for (const [k, v] of Object.entries(r.counters)) m.set(k, v);
  for (const [name, w] of Object.entries(r.byPass)) {
    m.set(`byPass.${name}.rounds`, w.rounds);
    m.set(`byPass.${name}.matches`, w.matches);
    m.set(`byPass.${name}.visits`, w.visits);
  }
  return m;
}

export interface Comparison {
  readonly over: readonly { key: string; old: number; now: number; ratio: number }[];
  readonly unpinned: readonly string[];
  readonly falls: readonly { key: string; old: number; now: number }[];
  /** Pinned keys the run no longer produced (a pass stopped running), excluding version-gated passes. */
  readonly vanished: readonly string[];
}

const passOfKey = (key: string): string | null => (key.startsWith("byPass.") ? key.slice(7, key.lastIndexOf(".")) : null);

/** `expectedAbsent`: pass names legitimately never visited on the pinned fixture (version-gated rungs). */
export function compareToBaseline(base: WorkBaseline, run: RunCounts, expectedAbsent: ReadonlySet<string> = new Set()): Comparison {
  const pinned = flatten(base);
  const now = flatten(run);
  const over: { key: string; old: number; now: number; ratio: number }[] = [];
  const unpinned: string[] = [];
  const falls: { key: string; old: number; now: number }[] = [];
  for (const [key, v] of now) {
    const old = pinned.get(key);
    if (old === undefined) {
      unpinned.push(key);
      continue;
    }
    if (v > old * TOLERANCE) over.push({ key, old, now: v, ratio: old === 0 ? Infinity : v / old });
    else if (v < old / TOLERANCE) falls.push({ key, old, now: v });
  }
  const vanished = [...pinned.keys()].filter((k) => {
    if (now.has(k)) return false;
    const n = passOfKey(k);
    return n === null || !expectedAbsent.has(n);
  });
  over.sort((a, b) => b.now - b.old - (a.now - a.old));
  return { over, unpinned, falls, vanished };
}

/** A total is explained only by new passes of the SAME stage, on the matching per-pass field; each
 *  total has its own budget (a pass's work is never offered to two totals). */
const TOTALS: Readonly<Record<string, { stage: "A" | "B"; field: "rounds" | "matches" | "visits" }>> = {
  aMatchCalls: { stage: "A", field: "matches" },
  bMatchCalls: { stage: "B", field: "matches" },
  aSiteRounds: { stage: "A", field: "rounds" },
  bSiteRounds: { stage: "B", field: "rounds" },
  bStmtVisits: { stage: "B", field: "visits" },
};

/** The baseline after a re-pin. Falls and additions write freely; a rise
 *  throws unless `reason` is given, except a total's rise covered by the
 *  newly added same-stage passes' own work x tolerance. A pinned key the run
 *  no longer has is a recorded `drop` and also needs the reason. */
export function planRepin(old: WorkBaseline | null, run: RunCounts, meta: { reason?: string; date: string; sha: string; treeHash: string; fixture: string; options: string }): WorkBaseline {
    const pinned = old === null ? new Map<string, number>() : flatten(old);
  const now = flatten(run);
  const history: HistoryRow[] = [...(old?.history ?? [])];
  const newPasses = Object.keys(run.byPass).filter((n) => old === null || !(n in old.byPass));
  const rises: string[] = [];
  const drops: string[] = [...pinned.keys()].filter((k) => !now.has(k));
  for (const [key, v] of now) {
    const was = pinned.get(key);
    if (was === undefined) {
      history.push({ date: meta.date, sha: meta.sha, key, old: null, new: v, kind: "add" });
    } else if (v > was) {
      const total = TOTALS[key];
      if (total !== undefined) {
        const added = newPasses.reduce((sum, n) => (run.byPass[n]!.stage === total.stage ? sum + run.byPass[n]![total.field] : sum), 0);
        if (v - was <= added * TOLERANCE) continue; // explained by the new same-stage passes
      }
      rises.push(key);
    }
  }
  if (rises.length > 0 || drops.length > 0) {
    if (meta.reason === undefined || meta.reason.trim() === "") throw new Error(`E_INPUT: rise/drop needs HBC2JS_WORK_REPIN_REASON (risen: ${rises.join(", ") || "none"}; dropped: ${drops.join(", ") || "none"})`);
    for (const key of rises) history.push({ date: meta.date, sha: meta.sha, key, old: pinned.get(key)!, new: now.get(key)!, kind: "rise", reason: meta.reason });
    for (const key of drops) history.push({ date: meta.date, sha: meta.sha, key, old: pinned.get(key)!, new: null, kind: "drop", reason: meta.reason });
  }
  return { fixture: meta.fixture, options: meta.options, treeHash: meta.treeHash, tolerance: TOLERANCE, counters: { ...run.counters }, byPass: JSON.parse(JSON.stringify(run.byPass)) as Record<string, PassWorkCounts>, history };
}
