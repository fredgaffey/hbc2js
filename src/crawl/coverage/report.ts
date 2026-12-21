// Coverage report (crawler build plan T20; spec-ui-crawler §5.4): per-episode `crawl.cov` records,
// dumped by the coverage prelude fragment (boot-host/prelude/coverage.ts), folded into one coverage/1
// object (`coverage.json`). For a decompiled `.hbc` original, each spliced function is mapped back to
// its HBC function index through the decompiler's provenance line (`// fn#K "name"`, the first line of
// every emitted function body), so the report can count "covered of the HBC function count".
import type { Coverage, CoverageFn } from "../schema.ts";
import type { CrawlRecord } from "../normalise.ts";
import type { FnSite } from "./map.ts";
import { decodeBits, encodeBits } from "./rle.ts";

/** The covered bitmap of one episode's trace: its one `crawl.cov` record, or null (no dump: the run
 *  did not reach its end, or coverage was off). More than one is a broken trace. */
export function covFromTrace(records: readonly CrawlRecord[]): string | null {
  const found = records.filter((r) => r.k === "crawl.cov");
  if (found.length > 1) throw new Error(`coverage: more than one crawl.cov record (${found.length}) in one episode`);
  if (found.length === 0) return null;
  const c = (found[0] as unknown as { covered?: unknown }).covered;
  if (typeof c !== "string") throw new Error("coverage: crawl.cov without a covered string");
  return c;
}

/** OR of the episodes' bitmaps (null = an episode without a dump, skipped), as canonical RLE. */
export function unionCovered(covs: readonly (string | null)[], functionCount: number): string {
  const out: number[] = new Array<number>(functionCount).fill(0);
  for (const c of covs) {
    if (c === null) continue;
    const b = decodeBits(c);
    if (b.length !== functionCount) throw new Error(`coverage: a crawl.cov bitmap has ${b.length} bits, expected ${functionCount}`);
    for (let i = 0; i < functionCount; i++) if (b[i] === 1) out[i] = 1;
  }
  return encodeBits(out);
}

const FN_LINE = /^\{\s*\/\/ fn#(\d+) /;

/** HBC function index per spliced function (same order as `sites`): the `// fn#K` line that opens the
 *  function's body, null for functions without one (decompiler helpers, or a bundle-js original). */
export function hbcFunctionIds(source: string, sites: readonly FnSite[]): (number | null)[] {
  return sites.map((s) => {
    if (s.expressionBody) return null;
    // the body's brace: the last `{` at or before the counter's offset, with no nested function between
    const nested = sites.find((n) => n.start > s.start && n.start < s.end);
    const stop = Math.min(nested ? nested.start : s.end, s.end);
    const brace = source.lastIndexOf("{", Math.min(s.insertAt, stop));
    if (brace < s.start) return null;
    const m = FN_LINE.exec(source.slice(brace, stop));
    return m ? Number(m[1]) : null;
  });
}

export function withHbcIds(map: readonly CoverageFn[], ids: readonly (number | null)[]): CoverageFn[] {
  if (ids.length !== map.length) throw new Error(`coverage: ${ids.length} HBC ids for ${map.length} functions`);
  return map.map((f, i) => ({ ...f, hbcFunctionId: ids[i]! }));
}

export function buildCoverageReport(o: {
  originalSha256: string; map: readonly CoverageFn[]; covered: readonly (string | null)[]; hbcFunctionCount: number | null;
}): Coverage {
  return {
    schema: "coverage/1",
    original: { sha256: o.originalSha256 },
    functionCount: o.map.length,
    hbcFunctionCount: o.hbcFunctionCount,
    map: o.map.map((f) => ({ ...f })),
    covered: unionCovered(o.covered, o.map.length),
  };
}

export function coverageCounts(c: Coverage): { covered: number; total: number; hbcCovered: number | null; hbcTotal: number | null } {
  const bits = decodeBits(c.covered);
  const hbc = new Set<number>();
  let covered = 0;
  for (const f of c.map) {
    if (bits[f.id] !== 1) continue;
    covered++;
    if (f.hbcFunctionId !== null) hbc.add(f.hbcFunctionId);
  }
  return { covered, total: c.functionCount, hbcCovered: c.hbcFunctionCount === null ? null : hbc.size, hbcTotal: c.hbcFunctionCount };
}
