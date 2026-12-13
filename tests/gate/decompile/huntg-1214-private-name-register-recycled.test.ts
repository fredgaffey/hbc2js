// huntg-1214 (fixture 1201): private-fields' fold of one class's private name
// deleted every privName store to the same (recycled) register, including the
// creation of a LATER class's private name. The decompiled output must print
// expected.txt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1201-private-name-register-recycled-across-classes");
for (const v of [98, 99]) {
  const file = join(dir, `v${v}.hbc`);
  test(`huntg-1214: 1201-private-name-register-recycled-across-classes v${v} decompiled prints expected.txt`, { skip: !existsSync(file) }, () => {
    const code = decompile(new Uint8Array(readFileSync(file)), { resolveV98Ambiguity: true }).code;
    const lines: string[] = [];
    const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
    runInNewContext(code, { print });
    assert.equal(lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
  });
}
