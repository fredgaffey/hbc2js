// huntk-1214 (fixture 1241): DeclareGlobalVar creates a NON-configurable
// global property, so `delete` on a top-level var returns false. The emitter's
// `globalThis.x = undefined` declaration is configurable. todo: the fix
// (defineProperty with configurable:false for every DeclareGlobalVar) rewrites
// the same lowering huntj-1214 touches (fixture 1230) and changes every
// golden's global prologue, so it waits for the orchestrator. Runs under a
// Hermes VM like huntk-1214-strict-global-store.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1241-global-var-not-deletable");
for (const v of [84, 94, 96, 98, 99]) {
  for (const mode of ["none", "on"] as const) {
    test(`huntk-1214: fixture 1241 global var not deletable v${v} --passes=${mode} prints expected.txt under Hermes`, { todo: "DeclareGlobalVar lowered configurable; fix pending orchestrator (huntj-1214 overlap, golden prologue change)" }, (t) => {
      const vm = findHermesVm(99);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      const r = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} });
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-gv1241-"));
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
