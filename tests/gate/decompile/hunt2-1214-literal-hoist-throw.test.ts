// hunt2-1214 (fixture 1010): array-literal and object-literal hoisted a pure
// register store (`k = 2` from `[k++, pk(x), k++]`) above the whole literal
// run, i.e. above an element that can throw. A catch/finally reading the
// register then saw the later value. The decompiled output of every version
// must print expected.txt (run in a node vm context, no Hermes VM needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const FIXTURES = ["1010-literal-hoist-past-throwing-element"];

for (const fixture of FIXTURES) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
  for (const v of [84, 94, 96, 98, 99]) {
    test(`hunt2-1214: ${fixture} v${v} decompiled prints expected.txt`, () => {
      const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
      const lines: string[] = [];
      const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
      runInNewContext(code, { print, Error, Object });
      assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
    });
  }
}
