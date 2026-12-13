// lowerperf-1214 (lowering-seam design reviews A/B/C, section 5): the
// register-writer queries of src/emit/lower.ts (`regWrittenOnlyBy`,
// `isLiteralUndefinedReg`, `readsGlobalObject`) used to rescan every
// instruction of the function per query. They now share one per-function
// writer index. This checks the index gives exactly the old scan's answers on
// a sample of real fixture functions, for every register at every position.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { decodeFunction, type Instruction } from "../../../src/disasm/decode.ts";
import { writtenRegisters } from "../../../src/cfg/reg-effects.ts";
import { buildRegWriterIndex, regWrittenOnlyByIndexed } from "../../../src/emit/lower.ts";

/** The pre-index implementation, verbatim in behaviour: scan back in the
 *  block, else require every function-wide write to satisfy `pred`. */
function oldScan(fnIns: readonly Instruction[], block: readonly Instruction[], index: number, r: number, pred: (ins: Instruction) => boolean): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const prev = block[i]!;
    if (writtenRegisters(prev).includes(r)) return pred(prev);
  }
  let writes = 0;
  for (const ins of fnIns) {
    if (!writtenRegisters(ins).includes(r)) continue;
    if (!pred(ins)) return false;
    writes++;
  }
  return writes > 0;
}

const PREDS: readonly ((ins: Instruction) => boolean)[] = [
  (i) => i.name === "LoadConstUndefined",
  (i) => i.name === "GetGlobalObject",
  (i) => i.name.startsWith("NewObject") || i.name.startsWith("NewArray") || i.name === "NewFastArray",
  (i) => i.name.startsWith("LoadConst"),
];

test("lowerperf-1214: the shared register-writer index answers exactly like the per-query function scan", () => {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs");
  const dirs = readdirSync(dir).sort().filter((_, i) => i % 7 === 0);
  let checked = 0;
  let trueAnswers = 0;
  for (const d of dirs) {
    for (const v of ["v84.hbc", "v99.hbc"]) {
      const path = join(dir, d, v);
      if (!existsSync(path)) continue;
      let mod: ReturnType<typeof parseHbc>;
      try { mod = parseHbc(new Uint8Array(readFileSync(path))); } catch { continue; }
      for (let fi = 0; fi < mod.functions.length; fi++) {
        const ins: readonly Instruction[] = decodeFunction(mod, fi).instructions;
        const ix = buildRegWriterIndex(ins);
        const regs = new Set<number>();
        for (const c of ins) for (const o of c.operands) if (o.role === "reg") regs.add(o.value);
        // Pseudo-blocks: fixed windows of the function (the answer depends only
        // on the block array, the index and the register).
        for (let s = 0; s < ins.length; s += 6) {
          const block: readonly Instruction[] = ins.slice(s, s + 6);
          // A block that is not a run of the function's own instruction
          // objects takes the fallback scan; it must answer the same.
          const copied: readonly Instruction[] = block.map((x) => ({ ...x }));
          for (let i = 0; i <= block.length; i++) {
            for (const r of regs) {
              for (const p of PREDS) {
                const want = oldScan(ins, block, i, r, p);
                assert.equal(regWrittenOnlyByIndexed(ix, block, i, r, p), want, `${d}/${v} fn#${fi} block@${s} i=${i} r${r}`);
                assert.equal(regWrittenOnlyByIndexed(ix, copied, i, r, p), oldScan(ins, copied, i, r, p), `copied ${d}/${v} fn#${fi} block@${s} i=${i} r${r}`);
                checked++;
                if (want) trueAnswers++;
              }
            }
          }
        }
      }
    }
  }
  assert.ok(checked > 10_000, `checked ${checked}`);
  assert.ok(trueAnswers > 100, `true answers ${trueAnswers}`);
});
