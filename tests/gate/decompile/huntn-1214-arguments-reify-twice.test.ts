// huntn-1214 (fixture 1270): a frame whose `arguments` is materialised by more
// than one ReifyArguments* (a loop body, a later branch, a closure hermesc
// v98/v99 inlined). In the VM only the first reify creates the object; the
// rest find it already in the lazy-arguments register. `__hbc_arguments` made
// a fresh copy every time, so a write through one copy vanished at the next
// reify (printed `loop: 4,4,4|x,y,z` instead of `w0,w1,w2`, and under
// --passes=none at v98/v99 `alias: 1-2-3 / 1-2-3`). The decompiled output must
// print expected.txt with passes on and off (node vm context; every written
// index is beyond the declared parameters, so Node's mapped sloppy arguments
// agree with Hermes's unmapped ones).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1270-arguments-reify-twice");
for (const v of [84, 94, 98, 99]) {
  for (const none of [false, true]) {
    test(`huntn-1214: 1270-arguments-reify-twice v${v}${none ? " --passes=none" : ""} decompiled prints expected.txt`, () => {
      const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true, passes: { none } }).code;
      const lines: string[] = [];
      const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
      runInNewContext(code, { print });
      assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
    });
  }
}
