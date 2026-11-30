// Sweep 7 2026-11-30 (docs/SWEEP-2026-11-26.md "Sweep 7", findings #37633):
// NEVER-WRITTEN:rN@__hbc_b_arraySpread(arg2):copy on react-navigation fn#6419.
// For `const [h, ...t] = xs; ... return [Number(h), ...t];` hermesc's rest
// loop bumps its index by a register written `= 1` in the rest block, and
// the optimizer reuses that register later as the spread's start index. The
// destructure pass deleted the rest loop with the `= 1` write, so the spread
// read a never-written register and printed `[4]` instead of `[4,5,6]`. The
// step register now joins the rest unit's state-escapes set, and the checker
// independently refuses any deleted register write that is read after the run.
//   631-destructure-rest-step-reread
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { bytecodeGlobals, staticFindings } from "../../../tools/sweep/static.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "631-destructure-rest-step-reread";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  for (const mode of ["none", "on"] as const) {
    test(`sweep 2026-11-30 destructure rest step reread: ${fixture} v${v} --passes=${mode} has no unwritten read and prints expected.txt`, (t) => {
      const hbc = join(dir, `v${v}.hbc`);
      if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
      const r = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} });
      const bad = staticFindings(r.code, fixture, v, bytecodeGlobals(r.module)).filter((f) => f.check === "NEVER-WRITTEN" || f.check === "READ-BEFORE-WRITE" || f.check === "FREE" || f.check === "TDZ");
      assert.deepEqual(bad.map((f) => `${f.sig} ${f.detail}`), []);
      const vm = findHermesVm(96);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-sweep7-"));
      try {
        const file = join(tmp, "out.js");
        writeFileSync(file, r.code);
        assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
}
