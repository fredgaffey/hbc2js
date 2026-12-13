// hunt1b-1214 (generalising hunt1-1214 / fixture 1000): the structurer
// duplicates blocks when it splits irreducible flow -- in practice a hermesc
// v84-v96 generator whose resume switch jumps into the middle of a loop -- so
// the same CFG block can be printed in two places. A stage-A rung rewrites one
// site; if a block of that site is also printed outside it, the other copy
// still reads the registers the rewrite hides or re-shapes (for-in's hidden
// enumerator index replayed the first key). The driver now refuses every
// stage-A site whose blocks are printed elsewhere (`blocksPrintedOutside`,
// src/passes/tree.ts), so no rung has to remember the check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { structure } from "../../../src/structure/index.ts";
import type { Stmt, StructuredFunction } from "../../../src/structure/ir.ts";
import { applyPasses } from "../../../src/passes/driver.ts";
import { blocksPrintedOutside } from "../../../src/passes/tree.ts";
import { loopCond } from "../../../src/passes/loop-cond/index.ts";
import type { Pass, PassContext } from "../../../src/passes/types.ts";
import { countingLoop } from "./synth.ts";

type Base = Omit<PassContext, "applied" | "structured" | "parentOf">;
const base = (cfg: ReturnType<typeof countingLoop>): Base => ({ analysis: null as unknown as PassContext["analysis"], functionIndex: 0, cfg, hbcVersion: 94, layoutClass: "hbc94" as PassContext["layoutClass"], diagnostic: () => {} });

test("hunt1b-1214: blocksPrintedOutside lists region blocks the tree prints outside the region", () => {
  const a: Stmt = { k: "block", cfgBlock: 1 };
  const b: Stmt = { k: "block", cfgBlock: 2 };
  const region: Stmt = { k: "seq", body: [a, b] };
  const copy: Stmt = { k: "block", cfgBlock: 1 };
  assert.deepEqual(blocksPrintedOutside({ k: "seq", body: [region, copy] }, [region]), [1]);
  assert.deepEqual(blocksPrintedOutside({ k: "seq", body: [region, { k: "block", cfgBlock: 3 }] }, [region]), []);
  // Both copies inside the region (a duplicate the rewrite owns) is not "elsewhere".
  const inner: Stmt = { k: "seq", body: [a, copy] };
  assert.deepEqual(blocksPrintedOutside({ k: "seq", body: [inner, b] }, [inner]), []);
  // Several region nodes (a site plus the sibling it folds in) count together.
  assert.deepEqual(blocksPrintedOutside({ k: "seq", body: [a, b, copy] }, [a, copy]), []);
});

test("hunt1b-1214: a stage-A site whose head block is printed elsewhere (a resume copy) is refused, not rewritten", () => {
  const cfg = countingLoop();
  const fn = structure(cfg);
  // The loop's head block (1) also printed after the loop, as a generator
  // resume copy would be; declared duplicated, as the structurer declares it.
  const dup: StructuredFunction = { ...fn, root: { k: "seq", body: [fn.root, { k: "block", cfgBlock: 1 }] }, duplicatedBlocks: [1] };
  const r = applyPasses(dup, [loopCond as Pass<Stmt>], base(cfg));
  assert.deepEqual(r.applied, []);
  assert.ok(r.diagnostics.some((d) => d.code === "W_PASS_REFUSED" && /printed-elsewhere/.test(d.message)), r.diagnostics.map((d) => d.message).join("\n"));
  // Control: the same function without the outside copy is rewritten.
  assert.deepEqual(applyPasses(fn, [loopCond as Pass<Stmt>], base(cfg)).applied.map((a) => a.pass), ["loop-cond"]);
});
