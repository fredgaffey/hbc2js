// Fixture 1150 at HBC 84, run under the Hermes v84 VM (`hbc2js equiv --hbc`):
// the v<=96 generator frame factory declares every register in the factory
// and runs the body in its `step` closure. The for-in binding printed as
// `for (let r2 in r7)` inside `step`; Hermes compiles without ES6 block
// scoping by default, so that `let` became one binding for the whole `step`
// closure, shadowing the factory's `r2`, and the earlier `r2 = __isReturn`
// threw "accessing an uninitialized variable" (DIVERGENT, not the Node-only
// gen4-1214 check, which passed). The binding now assigns the shared register.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const fixtures = ["1150-gen-for-in-nested-setup-printed-twice", "1860-gen-for-in-reused-key-register"];
for (const fixture of fixtures) {
  test(`fix1150: ${fixture} v84 decompiled output prints expected.txt under the Hermes v84 VM`, (t) => {
    const vm = findHermesVm(84);
    if (vm === null) return t.skip("no Hermes v84 VM (tools/hermesc/v84)");
    const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
    const hbc = join(dir, "v84.hbc");
    if (!existsSync(hbc)) return t.skip("v84 does not compile this fixture");
    const code = decompile(new Uint8Array(readFileSync(hbc))).code;
    assert.doesNotMatch(code, /for \(let r\d+ in /, "generator step closure must not re-declare a factory register");
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-fix1150-"));
    try {
      const file = join(tmp, "out.js");
      writeFileSync(file, code);
      assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
