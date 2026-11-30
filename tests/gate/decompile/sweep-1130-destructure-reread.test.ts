// Sweep 7 2026-11-30 (docs/SWEEP-2026-11-26.md "Sweep 7"): a new
// NEVER-WRITTEN:rN@ArrayExpression.0:copy cluster on react-navigation after
// the destructure pass learned closure-captured element targets (§8.2). For
// `const [on, setOn] = f(); use([on, setOn])` with `on`/`setOn` captured,
// hermesc stages each element in a register, copies it into the environment
// slot (`_e0_0 = r7`), and later reads the register again for the deps
// array. The pattern bound only `_e0_0`, dropping the register's write, so
// the array printed `[r7, r6]` of never-written registers (wrong value:
// `undefined`). The stage register now joins the state-escapes set.
//   630-destructure-captured-target-reread
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { bytecodeGlobals, staticFindings } from "../../../tools/sweep/static.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "630-destructure-captured-target-reread";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  for (const mode of ["none", "on"] as const) {
    test(`sweep 2026-11-30 destructure reread: ${fixture} v${v} --passes=${mode} has no unwritten read and prints expected.txt`, (t) => {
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
