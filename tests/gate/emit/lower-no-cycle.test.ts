// Lowering seam (docs/specs/05-emitter.md §4): the lowering modules
// (src/emit/lower.ts and its base layer src/emit/lower-*.ts) see the function
// being lowered only through `LoweringContext`, never through function.ts's
// `FunctionEmitter`, so no lower*.ts imports anything (not even a type) from
// ./function.ts and the lower <-> function import cycle stays gone. Inside the
// lowering family, runtime imports only go down the rank order
// lower-core 0 < lower-regs 1 < lower-plan 2 < opcode families 3 < lower 4
// (docs/specs/05-emitter.md §4, design split-ast-match-lower §2), so the split
// files cannot form a cycle among themselves either.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { importsOf } from "../../support/imports.ts";
import { repoRoot } from "../../support/paths.ts";

const EMIT = join(repoRoot(), "src", "emit");
const LOWER_FILES = readdirSync(EMIT).filter((n) => /^lower(-[\w-]+)?\.ts$/.test(n)).sort();
const RANK: Readonly<Record<string, number>> = { "lower-core.ts": 0, "lower-regs.ts": 1, "lower-plan.ts": 2, "lower-values.ts": 3, "lower-props.ts": 3, "lower-objects.ts": 3, "lower.ts": 4 };
const rankOf = (file: string): number => RANK[file] ?? 3;

/** Runtime import specifiers only: `import type` / `export type` lines erase at compile time. */
function runtimeImportsOf(source: string): string[] {
  return importsOf(source.split("\n").filter((l) => !/^\s*(import|export)\s+type\b/.test(l)).join("\n"));
}

test("the lowering family is lower.ts plus its base layer and opcode families (the glob is not vacuous)", () => {
  for (const f of ["lower.ts", "lower-core.ts", "lower-regs.ts", "lower-plan.ts", "lower-values.ts", "lower-props.ts", "lower-objects.ts"]) assert.ok(LOWER_FILES.includes(f), `missing src/emit/${f}; found ${LOWER_FILES.join(", ")}`);
});

test("no lower*.ts imports anything from ./function.ts (LS1 lowering seam)", () => {
  for (const file of LOWER_FILES) {
    const bad = importsOf(readFileSync(join(EMIT, file), "utf8")).filter((s) => /(^|\/)function(\.ts)?$/.test(s));
    assert.deepEqual(bad, [], `${file} must reach the function only through LoweringContext; found imports ${bad.join(", ")}`);
  }
});

test("runtime imports inside the lowering family only go to a lower rank", () => {
  for (const file of LOWER_FILES) {
    for (const spec of runtimeImportsOf(readFileSync(join(EMIT, file), "utf8"))) {
      const m = /^\.\/(lower(-[\w-]+)?\.ts)$/.exec(spec);
      if (m === null) continue;
      assert.ok(rankOf(m[1]!) < rankOf(file), `${file} (rank ${rankOf(file)}) imports ${m[1]} (rank ${rankOf(m[1]!)}) at runtime`);
    }
  }
});

test("importsOf sees a type-only import (the check is not vacuous)", () => {
  assert.deepEqual(importsOf('import type { FunctionEmitter } from "./function.ts";\n'), ["./function.ts"]);
});

test("runtimeImportsOf drops type-only imports and keeps value imports", () => {
  assert.deepEqual(runtimeImportsOf('import type { BlockPlan } from "./lower-plan.ts";\nimport { V } from "./lower-core.ts";\n'), ["./lower-core.ts"]);
});
