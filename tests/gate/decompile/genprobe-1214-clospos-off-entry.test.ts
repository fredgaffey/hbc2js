// genprobe-1214 (spec 33 clospos divergence): a generator / async function
// created off the entry block (inside try, inside an if) must still be
// recovered as `function*` / `async function`; otherwise RN's
// regenerator-runtime guard probes a plain Function and polyfills.
//   1153-spec33-clospos-generator-probe-off-entry
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "1153-spec33-clospos-generator-probe-off-entry";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  test(`genprobe-1214: ${fixture} v${v} recovers generators and prints expected.txt`, (t) => {
    const hbc = join(dir, `v${v}.hbc`);
    if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
    const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code;
    assert.ok((code.match(/function\s*\*/g) ?? []).length >= 2, "both generators recovered as function*");
    assert.ok((code.match(/async\s+function/g) ?? []).length >= 1, "async function recovered");
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-genprobe-1214-"));
    try {
      const shim = join(tmp, "node.js");
      writeFileSync(shim, `globalThis.print = (...a) => console.log(a.map(String).join(" "));\n${code}`);
      assert.equal(execFileSync(process.execPath, [shim], { encoding: "utf8" }), readFileSync(join(dir, "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
