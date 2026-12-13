// hunt2b-1214 (fixture 1060): super-call deleted a derived constructor's
// stores to a captured outer variable (an environment slot `_eD_S`) made
// before or inside the super() arguments, treating them as dead operand
// stores because nothing in the constructor reads the slot. The decompiled
// output must print expected.txt (node vm context, no Hermes VM needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1060-super-args-env-store");
for (const v of [98, 99]) {
  test(`hunt2b-1214: 1060-super-args-env-store v${v} decompiled prints expected.txt`, () => {
    const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
    const lines: string[] = [];
    const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
    runInNewContext(code, { print, Error, Object });
    assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
  });
}
