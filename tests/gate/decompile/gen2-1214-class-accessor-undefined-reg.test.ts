// gen2-1214 (random class/closure generator, seeds 16/23/30/41/53/56/62 cls):
// v98/v99 split a class accessor pair into two DefineOwnGetterSetterByVal
// instructions whose other half is an `undefined` register. When that register
// is reused later in the function it is not "written only by
// LoadConstUndefined", so the emitter passed it as a real half and the
// setter's definition wiped the getter. Node-only check: the decompiled
// output of every version prints expected.txt.
//   1132-class-accessor-undefined-reg-reused
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "1132-class-accessor-undefined-reg-reused";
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
