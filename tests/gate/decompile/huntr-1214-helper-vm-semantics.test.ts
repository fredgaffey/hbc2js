// huntr-1214 (fixtures 1290-1293): runtime helpers that diverged from the VM
// opcode or HermesBuiltin they stand for.
//   1290 copyDataProperties used [[Set]] (ran Object.prototype setters, turned
//        an own "__proto__" key into a prototype change) instead of defining.
//   1291 IteratorBegin/Next/Close went through Function.prototype.call.
//   1292 arraySpread re-read `next` every step, never checked that a result is
//        an object, and assigned (not defined) the elements.
//   1293 IteratorBegin's array fast path: the VM walks a real array by index
//        and never calls %ArrayIteratorPrototype%.next.
// Each decompiled fixture must print the VM's expected.txt. 1293 runs with
// --passes=none only: with passes on the output is a native for-of, which
// the real Hermes VM runs on its fast path but Node runs through the
// (overridden) array iterator.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const cases: ReadonlyArray<readonly [string, readonly ("on" | "none")[]]> = [
  ["1290-copy-data-properties-defines-not-sets", ["on", "none"]],
  ["1291-iterator-helpers-ignore-call-override", ["on", "none"]],
  ["1292-array-spread-iterator-protocol", ["on", "none"]],
  ["1293-array-destructure-fast-path", ["none"]],
];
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
        assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
      });
    }
  }
}
