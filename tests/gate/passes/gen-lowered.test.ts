// gen-lowered (docs/specs/passes/37-gen-lowered.md section 9): acceptance tests
// for the v>=97 lowered-generator rung, written before the rung exists. Every
// case is `todo` until the rung lands; the bodies run, so the todo report shows
// how far the current output is from the target. Fixtures 900-903 pin the
// shapes (section 2) and the negative twins (section 6).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";

const TODO = "gen-lowered (spec 37) not implemented yet";
const code = (fixture: string, v: number): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, `v${v}.hbc`))), { moduleName: fixture, resolveV98Ambiguity: true }).code;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;
const LOWERED = /__hbc_makeGeneratorLowered\(/g;

/** Source generators per fixture: every one must come back as a real
 *  `function*` whose body contains `yield`, with no lowered helper left. */
const RECOVERED: readonly (readonly [string, number])[] = [
  ["900-gen-lowered-interleave", 3],
  ["901-gen-lowered-try-finally", 2],
  ["902-gen-lowered-delegate", 4],
  ["903-gen-lowered-lookalike", 2],
  ["23-generator-basic", 2],
  ["24-generator-return-throw", 2],
  ["25-generator-delegation", 3],
];

test("gen-lowered: every v98/v99 generator in 900-903 and 23-25 is a function* with no __hbc_makeGeneratorLowered left (section 9 A1)", { todo: TODO }, () => {
  for (const [fixture, n] of RECOVERED) {
    for (const v of [98, 99]) {
      const src = code(fixture, v);
      assert.equal(count(src, LOWERED), 0, `${fixture} v${v}: lowered helper still called`);
      assert.ok(count(src, /function\*|\*[A-Za-z_$][\w$]*\(/g) >= n, `${fixture} v${v}: fewer than ${n} generators`);
      assert.doesNotMatch(src, /Generator functions may not be called on executing generators/, `${fixture} v${v}: re-entrancy trap left in the output`);
    }
  }
});

test("gen-lowered: try/catch/finally around yields is rebuilt as source try regions, not a handler-index slot (fixture 901, section 9 A2)", { todo: TODO }, () => {
  for (const v of [98, 99]) {
    const src = code("901-gen-lowered-try-finally", v);
    assert.ok(count(src, /\bfinally\s*\{/g) >= 3, `v${v}: expected the three source finally blocks`);
    assert.match(src, /yield 5/, `v${v}: the yield inside the outer finally is missing`);
    assert.doesNotMatch(src, /while \(true\)/, `v${v}: the handler dispatch loop survived`);
  }
});

test("gen-lowered: the inlined delegation loop becomes yield* (fixture 902, section 9 A3)", { todo: TODO }, () => {
  for (const v of [98, 99]) {
    const src = code("902-gen-lowered-delegate", v);
    assert.ok(count(src, /yield\*/g) >= 4, `v${v}: expected four source yield* expressions`);
    assert.doesNotMatch(src, /yield\* delegate must have a \.throw\(\) method/, `v${v}: the delegation loop's TypeError text survived`);
  }
});

test("gen-lowered: the hand-written protocol look-alike stays a plain function (fixture 903, section 9 A4 / R-GL1)", () => {
  // Not todo: holds today (nothing rewrites it) and must keep holding.
  for (const v of [98, 99]) {
    const src = code("903-gen-lowered-lookalike", v);
    assert.match(src, /function makeIter\(/, `v${v}: makeIter is no longer a plain function`);
    // land3-1213: fn-naming's name-only class (spec 05 section 4a) now gives
    // `_fn4` its `.name` `body` without a binding, printed `body = function (a1, a2)`.
    assert.match(src, /function body\(|function \w+\(action, value\)|function \w+\(a1, a2\)|body = function \(a1, a2\)/, `v${v}: the look-alike body was rewritten`);
    assert.match(src, /Generator functions may not be called on executing generators/, `v${v}: the look-alike's own TypeError text vanished`);
  }
});

test("gen-lowered: v<=96 output is untouched by the rung (versions predicate, section 3)", () => {
  // Not todo: holds today and must keep holding after the rung lands.
  for (const v of [84, 94, 96]) {
    assert.equal(count(code("900-gen-lowered-interleave", v), LOWERED), 0, `v${v}: lowered helper appeared below 97`);
  }
});

test("gen-lowered: the floor today is function* + yield* __hbc_makeGeneratorLowered for every v99 generator (section 1)", () => {
  // Not todo: pins the current floor (spec 25 BUGS L1 shell); flips when the rung lands
  // and the landing commit must update it alongside A1.
  for (const [fixture, n] of RECOVERED.slice(0, 4)) {
    const src = code(fixture, 99);
    assert.equal(count(src, /return yield\* __hbc_makeGeneratorLowered\(/g), n, `${fixture}: floor shell count`);
  }
});

test("gen-lowered evidence: .next/.throw/.return interleavings agree between the v99 VM and the recovered function* under Node (section 8)", { todo: "integration window: needs the Hermes VM and the equivalence harness; run by the orchestrator once the rung lands" }, () => {
  assert.fail("not run in the low-compute lane");
});
