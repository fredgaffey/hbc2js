// hunt3-1214 (adversarial probe round): regression fixtures for divergences
// found by compiling small adversarial programs and running the decompiled
// output against node. Each fixture decompiles with passes on at every
// version it builds for and must print its expected.txt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const runFixture = (fixture: string, versions: readonly string[]): void => {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
  const expected = readFileSync(join(dir, "expected.txt"), "utf8");
  for (const version of versions) {
    const file = join(dir, `${version}.hbc`);
    assert.ok(existsSync(file), `${file} missing; run tests/fixtures/build.sh`);
    const code = decompile(new Uint8Array(readFileSync(file)), { resolveV98Ambiguity: true, passes: {} }).code;
    const out: string[] = [];
    runInNewContext(code, { print: (...a: unknown[]) => out.push(a.map(String).join(" ")) });
    assert.equal(out.join("\n") + "\n", expected, version);
  }
};

const ALL = ["v84", "v94", "v96", "v98", "v99"];

// fn-naming bound a function as `undefined` / `NaN` / `Infinity`; its body's
// literal read of that value then resolved to the function itself.
test("hunt3-1214: a function named undefined/NaN/Infinity keeps reading the literal value (1020)", () => {
  runFixture("1020-fn-name-literal-global", ALL);
});

// closure-naming renamed an env slot to the closure's bytecode name
// `arguments` (implicitly rebound in every inner function) or a literal-value
// name; the inner closure's call then read the wrong binding.
test("hunt3-1214: closure-naming never names a slot arguments/undefined/NaN/Infinity (1021)", () => {
  runFixture("1021-closure-naming-implicit-name", ALL);
});
