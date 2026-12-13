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
import { LivenessUnknownList, livenessStrayQueries, resetLivenessStrayQueries, setLivenessStrict } from "../../../src/passes/liveness.ts";
import { repoRoot } from "../../support/paths.ts";

const CONSTRUCTS = join(repoRoot(), "tests/fixtures/constructs");

/** Every fixture using `#private` syntax (private-fields, LV2's migrated
 *  rung) plus every 6th other fixture, v99 plain binary. */
function sample(): string[] {
  const out: string[] = [];
  readdirSync(CONSTRUCTS).sort().forEach((name, n) => {
    const src = join(CONSTRUCTS, name, "source.js");
    if (!existsSync(join(CONSTRUCTS, name, "v99.hbc")) || !existsSync(src)) return;
    if (/#[A-Za-z_$]/.test(readFileSync(src, "utf8")) || n % 6 === 0) out.push(name);
  });
  return out;
}

test("liveness sentinel (c): zero stray (unknown-list) queries over a construct-corpus sample, strict mode", () => {
  const names = sample();
  const strays: string[] = [];
  setLivenessStrict(true);
  try {
    for (const name of names) {
      resetLivenessStrayQueries();
      try {
        decompile(readFileSync(join(CONSTRUCTS, name, "v99.hbc")), { resolveV98Ambiguity: true });
      } catch (e) {
        if (e instanceof LivenessUnknownList) strays.push(`${name}: threw`);
        // any other decompile failure is not this sentinel's business
      }
      if (livenessStrayQueries() !== 0) strays.push(`${name}: ${livenessStrayQueries()} stray`);
    }
  } finally {
    setLivenessStrict(false);
    resetLivenessStrayQueries();
  }
  assert.ok(names.length >= 60, `sample too small: ${names.length}`);
  assert.deepEqual(strays, []);
});
