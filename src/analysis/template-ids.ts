// src/analysis/template-ids.ts -- module-wide census of tagged-template site
// ids, docs/specs/passes/14-template-literal.md section 4, T2 guard 5.
//
// hermesc numbers a tagged-template site by its string content, not by its
// source position: two sites with the same text, in any two functions of the
// module, get the same id, and `CallBuiltin getTemplateObject` caches one
// frozen object per id, so both sites see one object (fixture
// 1900-tagged-template-shared-site-id). `template-literal` may fold a site back
// into a native tagged template only when its id has exactly one site in the
// whole module; otherwise a folded site and a shim site (or two folded sites
// under a non-Hermes engine) would see two objects. Nothing here is a pass:
// the framework hands the result to stage B as `ModuleView.templateIdSites`.
import type { ModuleAnalysis } from "../cfg/types.ts";
import type { Instruction } from "../disasm/decode.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import { getBuiltinTable } from "../tables/registry.ts";
import { argSlotBase } from "../emit/semantics.ts";

export interface TemplateIdCensus {
  /** Sites per resolved id. */
  readonly counts: ReadonlyMap<number, number>;
  /** `true` when some site's id could not be resolved (or a function failed
   *  to decode): then no id is provably unique. */
  readonly incomplete: boolean;
}

function constValue(ins: Instruction): number | null {
  if (ins.name === "LoadConstZero") return 0;
  if (ins.name === "LoadConstUInt8" || ins.name === "LoadConstInt") {
    const v = ins.operands[1]?.value;
    return typeof v === "number" ? v : null;
  }
  return null;
}

export function templateIdCensus(analysis: ModuleAnalysis): TemplateIdCensus {
  const mod = analysis.module;
  const counts = new Map<number, number>();
  const tableId = mod.layout.builtinTable;
  if (tableId === undefined) return { counts, incomplete: true };
  const builtins = getBuiltinTable(tableId).builtins;
  let incomplete = false;
  for (let f = 0; f < mod.functions.length; f++) {
    let blocks: readonly { readonly instructions: readonly Instruction[] }[];
    try {
      blocks = analysis.cfg(f).blocks;
    } catch {
      // A function the CFG cannot build may still hold a site.
      try {
        if (!analysis.decoded(f).instructions.some((i) => i.name === "CallBuiltin" || i.name === "CallBuiltinLong")) continue;
      } catch {
        /* undecodable: unknown */
      }
      incomplete = true;
      continue;
    }
    const idReg = argSlotBase(mod.header.version, mod.functions[f]!.header.frameSize) - 1;
    for (const b of blocks) {
      b.instructions.forEach((ins, i) => {
        if (ins.name !== "CallBuiltin" && ins.name !== "CallBuiltinLong") return;
        if (builtins[Number(ins.operands[1]?.value)]?.name !== "getTemplateObject") return;
        let id: number | null = null;
        for (let j = i - 1; j >= 0; j--) {
          const w = b.instructions[j]!;
          if (writtenRegisters(w).includes(idReg)) {
            id = constValue(w);
            break;
          }
        }
        if (id === null) incomplete = true;
        else counts.set(id, (counts.get(id) ?? 0) + 1);
      });
    }
  }
  return { counts, incomplete };
}
