// huntk-1214 (fixture 1240): `TryPutById` (strict-mode store to an undeclared
// global) throws ReferenceError when the global object lacks the property; it
// was lowered like a plain PutById and silently created the global. Runs the
// decompiled output under a Hermes VM so the thrown message is Hermes's own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1240-strict-assign-undeclared-global");
for (const v of [84, 94, 96, 98, 99]) {
  for (const mode of ["none", "on"] as const) {
    test(`huntk-1214: fixture 1240 strict undeclared global store v${v} --passes=${mode} prints expected.txt under Hermes`, (t) => {
      const vm = findHermesVm(99);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      const r = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} });
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-tp1240-"));
      try {
        const file = join(tmp, "out.js");
        writeFileSync(file, r.code);
        const out = runHermes(vm.path, file);
        assert.equal(out.lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
}
