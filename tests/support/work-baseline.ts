// Pure helpers for the counted-work gate (docs/PERF-TESTS.md "counted-work
// gate"): compare a run's counters with tests/golden/pass-work-baseline.json,
// and plan a re-pin under the one-way ratchet rules.
export interface PassWorkCounts {
  readonly rounds: number;
  readonly matches: number;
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
  readonly new: number;
  readonly kind: "rise" | "add";
  readonly reason?: string;
}
export interface WorkBaseline extends RunCounts {
  readonly fixture: string;
  readonly options: string;
  readonly treeHash: string;
  readonly tolerance: number;
  readonly history: readonly HistoryRow[];
}

/** Flat `key -> value` view: counters as-is, `byPass.<name>.<rounds|matches>`. */
export function flatten(r: RunCounts): Map<string, number> {
  const m = new Map<string, number>();
  for (const [k, v] of Object.entries(r.counters)) m.set(k, v);
  for (const [name, w] of Object.entries(r.byPass)) {
    m.set(`byPass.${name}.rounds`, w.rounds);
    m.set(`byPass.${name}.matches`, w.matches);
  }
  return m;
}

export interface Comparison {
  readonly over: readonly { key: string; old: number; now: number; ratio: number }[];
  readonly unpinned: readonly string[];
  readonly falls: readonly { key: string; old: number; now: number }[];
}

export function compareToBaseline(base: WorkBaseline, run: RunCounts): Comparison {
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
    if (v > old * base.tolerance) over.push({ key, old, now: v, ratio: old === 0 ? Infinity : v / old });
    else if (v < old / base.tolerance) falls.push({ key, old, now: v });
  }
  over.sort((a, b) => b.now - b.old - (a.now - a.old));
  return { over, unpinned, falls };
}

const TOTALS: Readonly<Record<string, "rounds" | "matches">> = {
  aMatchCalls: "matches",
  bMatchCalls: "matches",
  aSiteRounds: "rounds",
  bSiteRounds: "rounds",
};

/** The baseline after a re-pin. Falls and additions write freely; a rise
 *  throws unless `reason` is given, except a total's rise covered by the
 *  newly added passes' own work x tolerance. */
export function planRepin(old: WorkBaseline | null, run: RunCounts, meta: { reason?: string; date: string; sha: string; treeHash: string; fixture: string; options: string }): WorkBaseline {
  const tolerance = old?.tolerance ?? 1.1;
  const pinned = old === null ? new Map<string, number>() : flatten(old);
  const now = flatten(run);
  const history: HistoryRow[] = [...(old?.history ?? [])];
  const newPasses = Object.keys(run.byPass).filter((n) => old === null || !(n in old.byPass));
  const rises: string[] = [];
  for (const [key, v] of now) {
    const was = pinned.get(key);
    if (was === undefined) {
      history.push({ date: meta.date, sha: meta.sha, key, old: null, new: v, kind: "add" });
    } else if (v > was) {
      const kind = TOTALS[key];
      if (kind !== undefined) {
        const added = newPasses.reduce((s, n) => s + run.byPass[n]![kind], 0);
        if (v - was <= added * tolerance) continue; // explained by the new passes
      }
      rises.push(key);
    }
  }
  if (rises.length > 0) {
    if (meta.reason === undefined || meta.reason.trim() === "") throw new Error(`E_INPUT: rise needs HBC2JS_WORK_REPIN_REASON (risen: ${rises.join(", ")})`);
    for (const key of rises) history.push({ date: meta.date, sha: meta.sha, key, old: pinned.get(key)!, new: now.get(key)!, kind: "rise", reason: meta.reason });
  }
  return { fixture: meta.fixture, options: meta.options, treeHash: meta.treeHash, tolerance, counters: { ...run.counters }, byPass: JSON.parse(JSON.stringify(run.byPass)) as Record<string, PassWorkCounts>, history };
}
