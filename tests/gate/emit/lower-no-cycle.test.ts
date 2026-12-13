// Lowering seam (docs/specs/05-emitter.md §4): src/emit/lower.ts sees the
// function being lowered only through its own `LoweringContext`, never through
// function.ts's `FunctionEmitter`, so lower.ts imports nothing (not even a type)
// from ./function.ts and the lower <-> function import cycle stays gone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { importsOf } from "../../support/imports.ts";
import { repoRoot } from "../../support/paths.ts";

test("lower.ts imports nothing from ./function.ts (LS1 lowering seam)", () => {
  const src = readFileSync(join(repoRoot(), "src", "emit", "lower.ts"), "utf8");
  const bad = importsOf(src).filter((s) => /(^|\/)function(\.ts)?$/.test(s));
  assert.deepEqual(bad, [], `lower.ts must reach the function only through LoweringContext; found imports ${bad.join(", ")}`);
});

test("importsOf sees a type-only import (the check is not vacuous)", () => {
  assert.deepEqual(importsOf('import type { FunctionEmitter } from "./function.ts";\n'), ["./function.ts"]);
});
