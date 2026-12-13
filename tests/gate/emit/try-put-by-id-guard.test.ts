// huntf-1214: `TryPutById` (hermesc's strict-mode write of an undeclared
// global) throws a ReferenceError when the property does not exist; the
// emitter lowered it to a plain store that created the global. Fixture 1191.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";

test("huntf-1214: fixture 1191 keeps the strict undeclared-global write's ReferenceError at every version", () => {
  const dir = join(repoRoot(), "tests/fixtures/constructs/1191-strict-undeclared-global-write");
  const expected = readFileSync(join(dir, "expected.txt"), "utf8");
  for (const v of [84, 94, 96, 98, 99]) {
    const { code } = decompile(readFileSync(join(dir, `v${v}.hbc`)), { resolveV98Ambiguity: true, moduleName: "1191" });
    const lines: string[] = [];
    runInNewContext(code, { print: (...a: unknown[]) => lines.push(a.map(String).join(" ")), Object, ReferenceError });
    assert.equal(lines.join("\n") + "\n", expected, `v${v}`);
  }
});
