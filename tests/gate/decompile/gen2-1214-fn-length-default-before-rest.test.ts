// gen2-1214 (random class/closure generator, seed 1 nocls): hermesc v84-v96
// count header parameters only up to the first default, so a rest element
// after a default is not in `paramCount`; the emitter subtracted a rest slot
// whenever it saw `copyRestArgs` and dropped a real parameter, changing
// `Function.prototype.length` (`function f(a, b = 1, ...c)` printed 0, not 1).
// Node-only check: the decompiled output of every version prints expected.txt.
//   1130-fn-length-default-before-rest
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "1130-fn-length-default-before-rest";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  test(`gen2-1214: ${fixture} v${v} decompiled output prints expected.txt under Node`, (t) => {
    const hbc = join(dir, `v${v}.hbc`);
    if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
    const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code;
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-gen2-1214-"));
    try {
      const shim = join(tmp, "node.js");
      writeFileSync(shim, `globalThis.print = (...a) => console.log(a.map(String).join(" "));\n${code}`);
      assert.equal(execFileSync(process.execPath, [shim], { encoding: "utf8" }), readFileSync(join(dir, "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
