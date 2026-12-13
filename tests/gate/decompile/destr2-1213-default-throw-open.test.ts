// destr2-1213 (docs/specs/passes/16-destructure.md section 8.10; resolves the
// docs/BUGS.md destr-1213 row): hermesc v84-v96 emit no abrupt-close try
// around an array-pattern default, so a default that throws while the
// iterator is open never calls `return()` in the bytecode. Recovering
// `[a, b = f(), c] = it` would add that call, so at those versions the
// `destructure` rung refuses every default that may throw and keeps literal
// defaults. One expected.txt cannot hold both behaviours, so this is the T2
// check: each version's decompiled output must print exactly what the Hermes
// VM prints for that version's own bytecode (v84/v94 have no VM: their
// reference is the v96 bytecode, the same lowering), run under Node: the
// Hermes VM recompiles the decompiled source with the same quirk.
//   840-destructure-default-throw-open
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const fixture = "840-destructure-default-throw-open";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
for (const v of [84, 94, 96, 98, 99]) {
  test(`destr2-1213: ${fixture} v${v} decompiled output prints what its own bytecode prints`, (t) => {
    const hbc = join(dir, `v${v}.hbc`);
    if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
    const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code;
    const fn = (name: string): string => code.slice(code.indexOf(`function ${name}(`), code.indexOf("\n    }\n", code.indexOf(`function ${name}(`)));
    // A literal default cannot throw: still recovered (v84-v96 read it from
    // a hoisted constant register, `b = r6`).
    assert.match(fn("literalDefault"), /^\s*\[\w+, \w+ = \w+, \w+\] = a1;$/m, "literalDefault");
    const vm = findHermesVm(v >= 96 ? v : 96);
    if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
    const ref = v >= 96 ? hbc : join(dir, "v96.hbc");
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-destr2-1213-"));
    try {
      const file = join(tmp, "out.js");
      writeFileSync(file, code);
      const want = runHermes(vm.path, ref).lines.join("\n");
      if (v <= 96) assert.doesNotMatch(want, /return 2\nthrew Error/, "the v84-v96 lowering never closes on a throwing default");
      else assert.equal(want + "\n", readFileSync(join(dir, "expected.txt"), "utf8"), "HBC 98+ bytecode follows the JS semantics");
      assert.equal(runHermes(vm.path, file).lines.join("\n"), want, "decompiled (Hermes VM) vs bytecode");
      // The VM compiles the decompiled source with the same quirk, so it
      // cannot see an added close; Node runs it with the JS semantics.
      const shim = join(tmp, "node.js");
      writeFileSync(shim, `globalThis.print = (...a) => console.log(a.map(String).join(" "));\n${code}`);
      assert.equal(execFileSync(process.execPath, [shim], { encoding: "utf8" }).trimEnd(), want, "decompiled (Node) vs bytecode");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    if (v <= 96) {
      // A call, a property get and a `new` may throw with the iterator open.
      for (const f of ["callDefault", "getDefault", "newDefault"]) assert.match(fn(f), /__hbc_iterBegin\(/, f);
    }
  });
}
