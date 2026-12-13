// Ladder section 5.4 evidence (docs/specs/passes/38-closure-naming.md
// section 2): per bundle, the env-slot histogram (functions touching each
// slot), how many slots carry usable name evidence (the module-level
// candidates of src/analysis/closure-slots.ts), and how many of those the
// rung actually renamed (the slot name is gone from the decompiled text).
//   node tools/passes/closure-naming-census.ts <a.hbc> [b.hbc ...]
import { readFileSync } from "node:fs";
import { parseHbc } from "../../src/parse/module.ts";
import { analyseModule } from "../../src/cfg/index.ts";
import { closureSlotCensus } from "../../src/analysis/closure-slots.ts";
import { decompile } from "../../src/decompile.ts";

export interface CensusRow {
  readonly slots: number;
  readonly histogram: Record<string, number>;
  readonly candidates: number;
  readonly renamed: number;
}

export function census(bytes: Uint8Array): CensusRow {
  const c = closureSlotCensus(analyseModule(parseHbc(bytes)));
  const histogram: Record<string, number> = {};
  for (const n of c.functionsPerSlot.values()) {
    const k = n >= 5 ? "5+" : String(n);
    histogram[k] = (histogram[k] ?? 0) + 1;
  }
  const names = [...c.byOwner.values()].flat().map((x) => x.slotName);
  const code = names.length === 0 ? "" : decompile(bytes, { resolveV98Ambiguity: true }).code;
  const renamed = names.filter((n) => !new RegExp(`\\b${n}\\b`).test(code)).length;
  return { slots: c.functionsPerSlot.size, histogram, candidates: names.length, renamed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const total = { slots: 0, candidates: 0, renamed: 0, histogram: {} as Record<string, number> };
  for (const f of process.argv.slice(2)) {
    const r = census(new Uint8Array(readFileSync(f)));
    total.slots += r.slots;
    total.candidates += r.candidates;
    total.renamed += r.renamed;
    for (const [k, v] of Object.entries(r.histogram)) total.histogram[k] = (total.histogram[k] ?? 0) + v;
    if (process.argv.length <= 4) console.log(f, JSON.stringify(r));
  }
  console.log("TOTAL", JSON.stringify(total));
}
