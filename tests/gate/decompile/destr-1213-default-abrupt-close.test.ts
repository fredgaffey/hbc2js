// destr-1213 (docs/specs/passes/16-destructure.md section 8.9): HBC 98+
// wrap every per-element default of an array assignment pattern in an
// abrupt-close try (close the iterator unless done, rethrow). The
// `destructure` rung now matches that region; this is the T2 check that the
// recovered patterns run exactly like the bytecode at every version.
//   720-destructure-default-abrupt-close
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "720-destructure-default-abrupt-close";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  test(`destr-1213: ${fixture} v${v} recovers the defaulted patterns and prints expected.txt`, (t) => {
    const hbc = join(dir, `v${v}.hbc`);
    if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
    const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code;
    const fn = (name: string): string => code.slice(code.indexOf(`function ${name}(`), code.indexOf("\n    }\n", code.indexOf(`function ${name}(`)));
    if (v >= 98) {
      // Previously refused (pc-tracked-region) at HBC 98+: each now one pattern.
      assert.match(fn("only"), /^\s*\[\w+ = [^\n]+\] = a1;$/m);
      assert.match(fn("middle"), /^\s*\[\w+, \w+ = [^\n]+, \w+\] = a1;$/m);
      assert.match(fn("firstThen"), /^\s*\[\w+ = [^\n]+, \w+\] = a1;$/m);
      assert.match(fn("throwing"), /^\s*\[\w+, \w+ = [^\n]+, \w+\] = a1;$/m);
      for (const f of ["only", "middle", "firstThen", "throwing"]) assert.doesNotMatch(fn(f), /__hbc_iterBegin\(/, f);
      // Two defaults share one handler (a merged close block): recovered
      // since spec 16 section 8.11 (destrmerge-1213).
      assert.doesNotMatch(fn("twoDefaults"), /__hbc_iterBegin\(/);
    }
    const vm = findHermesVm(v >= 96 ? v : 96);
    if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-destr1213-"));
    try {
      const file = join(tmp, "out.js");
      writeFileSync(file, code);
      const want = readFileSync(join(dir, "expected.txt"), "utf8");
      // The VMs start at v96; older bytecode is only checked through its output.
      if (v >= 96) assert.equal(runHermes(vm.path, hbc).lines.join("\n") + "\n", want, "bytecode");
      assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", want, "decompiled");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
