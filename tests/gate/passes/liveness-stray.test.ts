// critique-liveness 4 / 5.3, the liveness plan's sentinel (c): every
// migrated caller of the liveness module asks about lists that are
// identity-reachable from its `fnBody` (BUGS L1: a copied or stale list gets
// a too-eager "dead"). Decompiles a sample of the construct corpus with the
// full pass pipeline in strict unknown-list mode and asserts zero stray
// queries. A rung whose exception the driver swallows still bumps the
// counter, so neither a throw nor a silent stray can pass unseen.
// The rn-template sentinel (c) (+25 s) is OPT-IN: set HBC2JS_SENTINEL_RN=1
// (to move to the integration tier once tsinfra-1214's tier manifest is on main).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { resetLivenessStrayQueries, setLivenessStrict } from "../../../src/passes/liveness.ts";
import { repoRoot } from "../../support/paths.ts";
import { rnTemplatePath } from "../../support/fixtures.ts";
import { strictRun } from "../../support/liveness-sentinel.ts";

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
        // strictRun (tests/support/liveness-sentinel.ts) reads the module's
        // strict-throw counter: a throw in rewrite/check is wrapped as
        // E_PASS_CRASH and would not look like LivenessUnknownList (review F5).
        const r = strictRun(name, () => void decompile(readFileSync(join(CONSTRUCTS, name, `v${v}.hbc`)), { resolveV98Ambiguity: true }));
        strays.push(...r.rows);
        framed += r.framed;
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

// prelanding-liveness 3b: one real (non-fixture) bundle, the rn-template, in
// strict mode. Skipped when the gitignored bundle is absent.
test("liveness sentinel (c): zero stray queries decompiling the rn-template bundle, strict mode", { skip: process.env.HBC2JS_SENTINEL_RN !== "1" ? "opt-in: set HBC2JS_SENTINEL_RN=1" : !existsSync(rnTemplatePath()) && "rn-template bundle not present" }, () => {
  const t0 = performance.now();
  setLivenessStrict(true);
  let r: { rows: string[]; framed: number };
  try {
    r = strictRun("rn-template", () => void decompile(readFileSync(rnTemplatePath())));
  } finally {
    setLivenessStrict(false);
    resetLivenessStrayQueries();
  }
  console.log(`liveness sentinel rn-template: ${r.framed} framed queries, ${Math.round(performance.now() - t0)} ms`);
  assert.deepEqual(r.rows, []);
});
