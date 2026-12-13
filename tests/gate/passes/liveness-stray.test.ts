// critique-liveness 4 / 5.3, the liveness plan's sentinel (c): every
// migrated caller of the liveness module asks about lists that are
// identity-reachable from its `fnBody` (BUGS L1: a copied or stale list gets
// a too-eager "dead"). Decompiles a sample of the construct corpus with the
// full pass pipeline in strict unknown-list mode and asserts zero stray
// queries. A rung whose exception the driver swallows still bumps the
// counter, so neither a throw nor a silent stray can pass unseen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { LivenessUnknownList, livenessFramedQueries, livenessStrayQueries, resetLivenessStrayQueries, setLivenessStrict } from "../../../src/passes/liveness.ts";
import { repoRoot } from "../../support/paths.ts";

const CONSTRUCTS = join(repoRoot(), "tests/fixtures/constructs");

/** v99: every fixture using `#private` syntax (private-fields, LV2's migrated
 *  rung) plus every 6th other fixture. v84/v94/v96 (prelanding-liveness 3a,
 *  opcode-era generators: sameFrame resume lists): every fixture with a
 *  generator or async function, plus the `#private` ones. LV4 (regThrowLive
 *  rung sites): every version also takes the method-read, optional-chain,
 *  object-literal(-arg) and array-literal fixtures. Plain binaries. */
const LV4_RUNGS = /method-read|optional-(?:chain|call)|objlit|object-literal|array-literal/;
function sample(v: number): string[] {
  const out: string[] = [];
  readdirSync(CONSTRUCTS).sort().forEach((name, n) => {
    const src = join(CONSTRUCTS, name, "source.js");
    if (!existsSync(join(CONSTRUCTS, name, `v${v}.hbc`)) || !existsSync(src)) return;
    const text = readFileSync(src, "utf8");
    if (/#[A-Za-z_$]/.test(text) || LV4_RUNGS.test(name) || (v === 99 ? n % 6 === 0 : v === 98 ? n % 6 === 0 : /function\s*\*|async /.test(text))) out.push(name);
  });
  return out;
}

for (const [v, min] of [[99, 60], [98, 30], [96, 30], [94, 30], [84, 30]] as const) {
  test(`liveness sentinel (c): zero stray (unknown-list, stale-key, non-root fnBody) queries over a construct-corpus sample, strict mode, v${v}`, () => {
    const t0 = performance.now();
    const names = sample(v);
    const strays: string[] = [];
    let framed = 0;
    setLivenessStrict(true);
    try {
      for (const name of names) {
        resetLivenessStrayQueries();
        try {
          decompile(readFileSync(join(CONSTRUCTS, name, `v${v}.hbc`)), { resolveV98Ambiguity: true });
        } catch (e) {
          if (e instanceof LivenessUnknownList) strays.push(`${name}: threw`);
          // any other decompile failure is not this sentinel's business
        }
        if (livenessStrayQueries() !== 0) strays.push(`${name}: ${livenessStrayQueries()} stray`);
        framed += livenessFramedQueries();
      }
    } finally {
      setLivenessStrict(false);
      resetLivenessStrayQueries();
    }
    console.log(`liveness sentinel v${v}: ${names.length} fixtures, ${framed} framed queries, ${Math.round(performance.now() - t0)} ms`);
    assert.ok(names.length >= min, `sample too small: ${names.length}`);
    // The root check ran: queries were made inside the driver with a known frame.
    if (v === 99) assert.ok(framed > 0, "no liveness query ran inside the driver: the sentinel is vacuous");
    assert.deepEqual(strays, []);
  });
}
