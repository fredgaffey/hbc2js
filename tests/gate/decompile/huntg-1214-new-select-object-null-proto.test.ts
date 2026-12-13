// huntg-1214 (fixture 1200): an unpaired SelectObject (hermesc v99 inlines a
// local constructor into its `new` site) was lowered with `instanceof Object`,
// which is false for a null-prototype object, so `new` dropped the object the
// constructor returned. The decompiled output must print expected.txt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1200-new-select-object-null-proto");
for (const v of [84, 94, 96, 98, 99]) {
  const file = join(dir, `v${v}.hbc`);
  test(`huntg-1214: 1200-new-select-object-null-proto v${v} decompiled prints expected.txt`, { skip: !existsSync(file) }, () => {
    const code = decompile(new Uint8Array(readFileSync(file)), { resolveV98Ambiguity: true }).code;
    const lines: string[] = [];
    const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
    runInNewContext(code, { print });
    assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
  });
}
