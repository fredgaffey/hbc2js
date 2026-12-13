// huntr-1214 (fixtures 1290-1293): runtime helpers that diverged from the VM
// opcode or HermesBuiltin they stand for.
//   1290 copyDataProperties used [[Set]] (ran Object.prototype setters, turned
//        an own "__proto__" key into a prototype change) instead of defining.
//   1291 IteratorBegin/Next/Close went through Function.prototype.call.
//   1292 arraySpread re-read `next` every step, never checked that a result is
//        an object, and assigned (not defined) the elements.
//   1293 IteratorBegin's array fast path: the VM walks a real array by index
//        and never calls %ArrayIteratorPrototype%.next.
// Each decompiled fixture must print the VM's output under Node. 1293 runs
// with --passes=none only: with passes on the output is a native for-of,
// which the real Hermes VM runs on its fast path but Node runs through the
// (overridden) array iterator. 1293's expected.txt is Node's spec trace (the
// fixture convention; reference-policy lists it as a Hermes-vs-Node
// divergence), so its Node check compares with the recorded VM trace below.
// The second block is the real check: every version's decompile, both modes,
// compiled and run by the Hermes VM, prints what the VM prints for the
// fixture's own bytecode (1290 is compared with v99's VM: the v94 VM's
// copyDataProperties also drops inherited keys, see reference-policy.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const cases: ReadonlyArray<readonly [string, readonly ("on" | "none")[]]> = [
  ["1290-copy-data-properties-defines-not-sets", ["on", "none"]],
  ["1291-iterator-helpers-ignore-call-override", ["on", "none"]],
  ["1292-array-spread-iterator-protocol", ["on", "none"]],
  ["1293-array-destructure-fast-path", ["none"]],
];
// tools/hermes-vm/v94..v99 running each fixture's own 1293 bytecode.
const HERMES_TRACE: Readonly<Record<string, string>> = {
  "1293-array-destructure-fast-path": "7 8\n1\n2\n1\n2\n3\n4\n3,4\n5\nown\n",
};
for (const [name, modes] of cases) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", name);
  for (const v of [84, 94, 96, 98, 99]) {
    for (const mode of modes) {
      const file = join(dir, `v${v}.hbc`);
      test(`huntr-1214: ${name} v${v} passes=${mode} decompiled prints expected.txt`, { skip: !existsSync(file) }, () => {
        const code = decompile(new Uint8Array(readFileSync(file)), { resolveV98Ambiguity: true, ...(mode === "none" ? { passes: { none: true } } : {}) }).code;
        const lines: string[] = [];
        const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
        runInNewContext(code, { print });
        assert.equal(lines.join("\n") + "\n", HERMES_TRACE[name] ?? readFileSync(join(dir, "expected.txt"), "utf8"));
      });
    }
  }
}

for (const [name] of cases) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", name);
  for (const v of [84, 94, 96, 98, 99]) {
    for (const mode of ["on", "none"] as const) {
      test(`huntr-1214: ${name} v${v} passes=${mode} decompiled prints the VM's trace under the Hermes VM`, (t) => {
        const vm = findHermesVm(99);
        if (vm === null || !existsSync(join(dir, `v${v}.hbc`))) return t.skip("no Hermes VM (tools/hermes-vm) or no .hbc");
        const reference = runHermes(vm.path, join(dir, "v99.hbc")).lines.join("\n");
        const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true, ...(mode === "none" ? { passes: { none: true } } : {}) }).code;
        const tmp = mkdtempSync(join(tmpdir(), "hbc2js-huntr-"));
        try {
          const file = join(tmp, "out.js");
          writeFileSync(file, code);
          assert.equal(runHermes(vm.path, file).lines.join("\n"), reference);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  }
}
