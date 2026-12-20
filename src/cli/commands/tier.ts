// cli-heads: gate sweep
import { runTier, hbc2jsDecompiler } from "../../harness/tiers.ts";
import type { Tier } from "../../harness/tiers.ts";
import { VERDICT } from "../../harness/ladder.ts";
import type { OracleName } from "../../harness/ladder.ts";

// ---------------------------------------------------------------------------
// `hbc2js gate` / `hbc2js sweep` — docs/specs/06-harness.md §7, §9.
// ---------------------------------------------------------------------------

interface TierArgs {
  readonly json: boolean;
  readonly only: string[] | undefined;
  readonly versions: number[] | undefined;
  /** `--identity`: score the harness's identity stand-in, not the decompiler. */
  readonly identity: boolean;
  readonly oracles: OracleName[] | undefined;
}

function parseTierArgs(argv: readonly string[]): TierArgs {
  let json = false;
  let only: string[] | undefined;
  let versions: number[] | undefined;
  let identity = false;
  let oracles: OracleName[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "--identity") identity = true;
    else if (a === "--oracles") oracles = String(argv[++i]).split(",").filter((s) => s.length > 0) as OracleName[];
    else if (a === "--only") only = String(argv[++i]).split(",").filter((s) => s.length > 0);
    else if (a === "--versions") versions = String(argv[++i])
        .split(",")
        .filter((s) => s.length > 0)
        .map(Number);
  }
  return { json, only, versions, identity, oracles };
}

export async function runTierCmd(tier: Tier, argv: readonly string[]): Promise<number> {
  const o = parseTierArgs(argv);
  // review M4-H1: the gate scored the *identity* decompiler by default, so the
  // command the docs point at contained no execution-equivalence check of the
  // decompiler at all. The real one is the default now; `--identity` keeps the
  // harness self-test reachable.
  const report = await runTier({
    tier,
    ...(o.identity ? {} : { decompiler: hbc2jsDecompiler }),
    ...(o.oracles !== undefined ? { oracles: o.oracles } : {}),
    ...(o.only !== undefined ? { only: o.only } : {}),
    ...(o.versions !== undefined ? { versions: o.versions } : {}),
  });
  if (o.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(`${tier}: ${report.summary.pass} PASS, ${report.summary.divergent} DIVERGENT, ${report.summary.inconclusive} INCONCLUSIVE, ${report.summary.error} ERROR (${report.results.length} checked, ${report.skippedByDesign.length} skipped-by-design)\n`);
    for (const r of report.results) {
      if (r.verdict !== VERDICT.PASS) {
        process.stdout.write(`  ${r.verdict.padEnd(12)} ${r.fixture.name}: ${r.oracles.map((x) => `${x.oracle}=${x.verdict}${x.detail !== undefined ? ` (${x.detail})` : ""}`).join("; ")}\n`);
      }
    }
    const caveatCount = report.results.reduce((n, r) => n + r.caveats.length, 0);
    if (caveatCount > 0) process.stdout.write(`  (${caveatCount} PASS-with-caveat — see docs/DECISIONS.md D14)\n`);
  }
  return report.summary.divergent + report.summary.error > 0 ? 1 : report.summary.inconclusive > 0 ? 2 : 0;
}
