// hunt8-1214 (fixture 1080): a class created inside a loop (or at two sites)
// that class-recover does not raise kept its constructor as one hoisted
// function declaration, so every iteration returned the same constructor
// object. The decompiled output must print expected.txt (node vm context).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1080-class-identity-in-loop");
for (const v of [98, 99]) {
  test(`hunt8-1214: 1080-class-identity-in-loop v${v} decompiled prints expected.txt`, () => {
    const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
    const lines: string[] = [];
    const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
    runInNewContext(code, { print });
    assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
  });
}
