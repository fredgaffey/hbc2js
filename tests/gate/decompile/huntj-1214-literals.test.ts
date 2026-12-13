// huntj-1214 (fixture 1230): a top-level `var __proto__` was declared as
// `globalThis.__proto__ = undefined`, which runs the inherited
// Object.prototype.__proto__ setter instead of creating the own binding that
// DeclareGlobalVar creates, so the later `globalThis.__proto__ = v` replaced
// the global object's prototype. Runs decompiled vs expected.txt under a Hermes
// VM: node's vm context forwards global stores to the sandbox object with a
// plain [[Set]], which hits the same setter, so it cannot host this check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1230-global-var-named-proto");
for (const v of [84, 94, 96, 98, 99]) {
  for (const mode of ["none", "on"] as const) {
    test(`huntj-1214: fixture 1230 global var __proto__ v${v} --passes=${mode} prints expected.txt under Hermes`, (t) => {
      const vm = findHermesVm(99);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      const r = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} });
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-gp1230-"));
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
