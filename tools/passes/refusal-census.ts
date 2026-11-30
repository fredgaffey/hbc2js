// Pass-refusal census: decompile a bundle with the default pass pipeline and
// aggregate every W_PASS_REFUSED / W_PASS_ABANDONED diagnostic by pass and
// reason, so the ladder's next rung can be picked by measured site count
// (docs/specs/passes/00-LADDER.md). Read-only; prints a table (or --json).
//
//   node --max-old-space-size=12000 tools/passes/refusal-census.ts <in.hbc> [--json]
import { readFileSync } from "node:fs";
import { decompile } from "../../src/decompile.ts";

export interface CensusRow { readonly pass: string; readonly reason: string; readonly sites: number; readonly functions: number; readonly samples: readonly number[] }

export function census(diagnostics: readonly { readonly code: string; readonly message: string; readonly context?: unknown }[]): CensusRow[] {
  const rows = new Map<string, { pass: string; reason: string; sites: number; functions: number; samples: number[] }>();
  for (const d of diagnostics) {
    let pass: string;
    let reason: string;
    let n = 1;
    let fn: number | null = null;
    if (d.code === "W_PASS_REFUSED") {
      const ctx = d.context as { pass?: string; reason?: string; count?: number } | undefined;
      const m = /^pass (\S+) refused \d+ site\(s\): (.*)$/s.exec(d.message);
      pass = ctx?.pass ?? m?.[1] ?? "?";
      reason = ctx?.reason ?? m?.[2] ?? d.message;
      n = ctx?.count ?? 1;
    } else if (d.code === "W_PASS_ABANDONED") {
      const m = /^pass (\S+) left fn#(\d+) @\d+ as is: (.*)$/s.exec(d.message);
      fn = m === null ? null : Number(m[2]);
      pass = m?.[1] ?? "?";
      reason = `ABANDONED: ${(m?.[3] ?? d.message).replace(/\br\d+\b/g, "rN").slice(0, 80)}`;
    } else continue;
    const key = `${pass}\u0000${reason}`;
    const r = rows.get(key) ?? { pass, reason, sites: 0, functions: 0, samples: [] };
    if (fn !== null && r.samples.length < 5) r.samples.push(fn);
    r.sites += n;
    r.functions += 1;
    rows.set(key, r);
  }
  return [...rows.values()].sort((a, b) => b.sites - a.sites);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  if (file === undefined) {
    process.stderr.write("usage: refusal-census.ts <in.hbc> [--json]\n");
    process.exit(2);
  }
  const result = decompile(new Uint8Array(readFileSync(file)), {});
  const rows = census(result.diagnostics);
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  else for (const r of rows) process.stdout.write(`${String(r.sites).padStart(7)} ${String(r.functions).padStart(6)}  ${r.pass}  ${r.reason}${r.samples.length > 0 ? `  [fn#${r.samples.join(",")}]` : ""}\n`);
}
