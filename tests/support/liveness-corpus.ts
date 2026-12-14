// Test support: the stage-B input bodies of the construct-fixture corpus, one
// per function, for the liveness differential tests (landing LV1 of the
// liveness plan; reused by LV3+ census and LV9's frozen-reference
// differential). Runs the real emitter with stage A on and taps `astPasses`
// to record each function's body as stage B would receive it, returning it
// unchanged (stage B itself is not run). Memoised per version.
import { analyseModule } from "../../src/cfg/index.ts";
import { parseForDecompile } from "../../src/decompile.ts";
import type { Stmt } from "../../src/emit/ast.ts";
import { emitModule } from "../../src/emit/index.ts";
import { passHook } from "../../src/passes/index.ts";
import { listFixtures } from "./fixtures.ts";

export interface CorpusBody {
  readonly fixture: string;
  readonly functionIndex: number;
  readonly body: readonly Stmt[];
}

const memo = new Map<number, readonly CorpusBody[]>();

/** Every function body of every construct fixture's plain (not .min/.obf,
 *  not -public) binary at `version`. A fixture that fails to decompile
 *  contributes the bodies emitted before the failure. */
export function livenessCorpus(version: number): readonly CorpusBody[] {
  const hit = memo.get(version);
  if (hit !== undefined) return hit;
  const out: CorpusBody[] = [];
  for (const f of listFixtures({ group: "constructs", version })) {
    for (const b of f.binaries) {
      if (b.variant !== "" || !/[/\\]v\d+\.hbc$/.test(b.path)) continue;
      try {
        const { module } = parseForDecompile(b.bytes());
        const analysis = analyseModule(module, { strictEnv: true });
        emitModule(analysis, {
          moduleName: "input.hbc",
          provenanceComments: false,
          strictEnv: true,
          passes: passHook(analysis),
          astPasses: (fn, cfg) => {
            if (fn.k === "func") out.push({ fixture: f.name, functionIndex: cfg.functionIndex, body: fn.body });
            return { fn, diagnostics: [] };
          },
        });
      } catch {
        // unrelated decompile failure: keep what was captured
      }
    }
  }
  memo.set(version, out);
  return out;
}
