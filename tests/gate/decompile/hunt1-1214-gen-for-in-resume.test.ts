// hunt1-1214 (docs/specs/passes/21-for-in-for-of.md, P6 "enumerator state
// read from a resume copy"): in a generator whose for-in body yields after a
// guarded `continue`, hermesc v84-v96 jump from the resume switch straight to
// the loop head, so the structurer prints the `GetNextPName` head twice. The
// for-in rung used to turn the entry copy into `for (k in o)` -- a hidden
// enumerator that never advances the index register the resume copy reads --
// so the first key came back after the first yield. Node-only check: the
// decompiled output of every version prints expected.txt.
//   1000-gen-for-in-continue-yield
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "1000-gen-for-in-continue-yield";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  test(`hunt1-1214: ${fixture} v${v} decompiled output prints expected.txt under Node`, (t) => {
    const hbc = join(dir, `v${v}.hbc`);
    if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
    const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code;
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-hunt1-1214-"));
    try {
      const shim = join(tmp, "node.js");
      writeFileSync(shim, `globalThis.print = (...a) => console.log(a.map(String).join(" "));\n${code}`);
      assert.equal(execFileSync(process.execPath, [shim], { encoding: "utf8" }), readFileSync(join(dir, "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
