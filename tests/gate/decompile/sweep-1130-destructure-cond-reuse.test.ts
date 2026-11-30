// Sweep 8 finding #37732 (react-navigation-example fn#11288, HBC 98):
// NEVER-WRITTEN:rN@CallExpression.1:copy. hermesc reuses a later array
// element's register as scratch on a throwing invariant path (the message
// concat) before the normal path reads the element. The destructure pass's
// deadness proof took that nested first def as a kill, printed the elements
// as holes (`[r16, arr3, , ,] = a1`) and dropped their writes, so
// `r14(r16, r9)` read a never-written register. Only an unconditional
// redefinition kills now (`liveOnEntry`, src/passes/ast.ts), in the matcher
// and in the checker's dropped-write rescan.
//   632-destructure-conditional-reuse-reread
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile, decompileFunction } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { bytecodeGlobals, staticFindings } from "../../../tools/sweep/static.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "632-destructure-conditional-reuse-reread";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  for (const mode of ["none", "on"] as const) {
    test(`sweep 8 #37732: ${fixture} v${v} --passes=${mode} has no unwritten read and prints expected.txt`, (t) => {
      const hbc = join(dir, `v${v}.hbc`);
      if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
      const r = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} });
      const bad = staticFindings(r.code, fixture, v, bytecodeGlobals(r.module)).filter((f) => f.check === "NEVER-WRITTEN" || f.check === "READ-BEFORE-WRITE" || f.check === "FREE" || f.check === "TDZ");
      assert.deepEqual(bad.map((f) => `${f.sig} ${f.detail}`), []);
      if (mode === "on" && v >= 98) assert.match(r.code, /\[\w+, \w+, \w+, \w+\] = a1;/);
      const vm = findHermesVm(96);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-sweep8-"));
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

test("sweep 8 #37732: fn#11288 binds all four elements (no holes) and leaves no unwritten read", (t) => {
  const hbc = join(repoRoot(), "tests", "fixtures", "bundles", "react-navigation-example-0.85.3", "react-navigation-example.hbc");
  if (!existsSync(hbc)) return t.skip("bundle not present");
  const r = decompileFunction(new Uint8Array(readFileSync(hbc)), 11288);
  const body = r.code.slice(r.code.indexOf("function _fn11288("));
  assert.match(body, /\[r16, \w+, \w+, \w+\] = a1;/);
  assert.doesNotMatch(body, /, ,\] = a1;/);
  assert.equal(r.diagnostics.some((d) => d.code === "W_PASS_ABANDONED" && /destructure/.test(d.message)), false);
});
