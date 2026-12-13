// hunti-1214 (fixture 1220): an environment created inside a loop (an IIFE
// hermesc v98/v99 inlined) whose closure list includes a GRANDCHILD -- a
// closure created inside the child over the child's own closure environment.
// Its CreateClosure is not in the loop function's CFG, so the loop-local
// classification treated it as "creation site not found", kept the
// environment function-wide, and every iteration's closure shared the last
// iteration's slot (printed T!!0011 instead of T!!001). The decompiled output
// must print expected.txt (node vm context; v84/v94 do not inline the IIFEs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1220-loop-env-grandchild-closure");
for (const v of [84, 94, 98, 99]) {
  test(`hunti-1214: 1220-loop-env-grandchild-closure v${v} decompiled prints expected.txt`, () => {
    const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
    const lines: string[] = [];
    const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
    runInNewContext(code, { print });
    assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
  });
}
