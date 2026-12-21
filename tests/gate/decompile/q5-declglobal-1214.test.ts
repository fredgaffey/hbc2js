// q5-declglobal-1214 (fixtures 1300-1302): DeclareGlobalVar lowers to
// `__hbc_declareGlobal`, a non-configurable defineProperty on the global
// object, so a top-level `var` cannot be deleted (1300), a later store keeps it
// non-configurable (1301), and redeclaring a configurable host global makes it
// non-configurable + enumerable as the VM does (1302). Runs the decompiled
// output under a Hermes VM like huntk-1214-global-var-not-deletable.test.ts.
// The oracle is the VM's own run of the ORIGINAL bytecode (D14), not
// expected.txt: expected.txt is the source under Node (HA-08), and 1302 is a
// known Node-vs-Hermes divergence, so its expected.txt is V8's answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const FIXTURES = ["1300-global-var-nonconfigurable", "1301-global-var-reassign-after-define", "1302-global-var-redeclare-host"];
for (const name of FIXTURES) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", name);
  for (const v of [84, 94, 96, 98, 99]) {
    for (const mode of ["none", "on"] as const) {
      test(`q5-declglobal-1214: fixture ${name} v${v} --passes=${mode} prints what the Hermes VM prints for the original bytecode`, (t) => {
        const vm = findHermesVm(99);
        if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
        const r = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} });
        assert.match(r.code, /__hbc_declareGlobal\("/);
        assert.doesNotMatch(r.code, /hasOwnProperty\.call\(globalThis/);
        const tmp = mkdtempSync(join(tmpdir(), "hbc2js-q5-"));
        try {
          const file = join(tmp, "out.js");
          writeFileSync(file, r.code);
          const out = runHermes(vm.path, file);
          // Same-version VM on vNN.hbc; where none exists (v84), the v99 VM on v99.hbc.
          const own = findHermesVm(v);
          const oracle = own !== null ? runHermes(own.path, join(dir, `v${v}.hbc`)) : runHermes(vm.path, join(dir, "v99.hbc"));
          assert.ok(oracle.lines.length > 0, "the oracle run printed nothing");
          assert.equal(out.lines.join("\n"), oracle.lines.join("\n"));
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  }
}
