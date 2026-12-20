// export-perf-1215: rendering one export module must not re-read the whole
// bundle. A real 29 MB bundle (72k functions, 5292 modules) sat silent in the
// render phase for 35+ minutes: each module's pass hooks built a fresh module
// view, whose lazily computed whole-bundle facts (babel-async slots, this-free
// slots, the closure-slot census) each decoded every function again -- per
// module, so the phase was modules x functions. The facts depend on the
// analysis alone and are now computed once per analysis.
//
// Deterministic metric, not wall time: calls to `analysis.decoded` while
// rendering many modules: at most one bundle-wide read per fact, and the
// modules that read no fact must together decode fewer functions than the
// bundle has.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { analyseModule } from "../../../src/cfg/index.ts";
import { buildInventoryFromModule } from "../../../src/deps/inventory.ts";
import { renderReadableOutcome } from "../../../src/export/tiers.ts";
import type { ModuleAnalysis } from "../../../src/cfg/types.ts";

const BUNDLE = join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc");

test("export render: whole-bundle decodes happen once per analysis, not once per module (export-perf-1215)", () => {
  const bytes = new Uint8Array(readFileSync(BUNDLE));
  const mod = parseHbc(bytes);
  const factories = buildInventoryFromModule(mod).modules.map((m) => m.factoryFunctionIndex);
  const base = analyseModule(mod, { strictEnv: false });
  let decodes = 0;
  const counted: ModuleAnalysis = Object.create(base, {
    decoded: { value: (i: number) => (decodes++, base.decoded(i)) },
  }) as ModuleAnalysis;
  const n = mod.functions.length;
  const K = Math.min(80, factories.length);
  const perModule: number[] = [];
  for (let k = 0; k < K; k++) {
    const before = decodes;
    renderReadableOutcome({ analysis: counted, factoryFn: factories[k]!, moduleId: k, requestedTier: "passes", rendersJsx: false, moduleName: "index.android.hbc" });
    perModule.push(decodes - before);
  }
  // A module may be the first to need one of the three whole-bundle facts
  // (babel-async, this-free, closure-slot census) and pay a bundle's worth
  // for it; that happens at most once per fact, never once per module.
  const whole = perModule.filter((d) => d >= n).length;
  const rest = perModule.filter((d) => d < n).reduce((a, b) => a + b, 0);
  const msg = `per-module decodes over ${K} modules (bundle has ${n} functions): ${perModule.join(",")}`;
  assert.ok(whole <= 3, `${whole} modules each decoded the whole bundle; ${msg}`);
  assert.ok(rest < n, `the other modules decoded ${rest} functions together; ${msg}`);
});
