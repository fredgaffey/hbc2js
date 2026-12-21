// docs/specs/passes/34-babel-async-helper.md: the module-level proof that an
// env slot holds Babel's asyncToGenerator, and the `babel-async` rung that
// turns `(0, slot.default)(function* ...)` into an `async function`.
// Rung-owned properties only (CONSOLIDATION section B item 7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseHbc } from "../../../src/parse/module.ts";
import { analyseModule } from "../../../src/cfg/index.ts";
import { babelAsyncSlots } from "../../../src/analysis/babel-async.ts";
import { repoRoot } from "../../support/paths.ts";
import { cachedDecompile } from "../../support/decompiled.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const VERSIONS = ["v84", "v94", "v96", "v98", "v99"] as const;
const hbc = (fixture: string, v: string): Uint8Array => readFileSync(join(CONSTRUCTS, fixture, `${v}.hbc`));
const slots = (bytes: Uint8Array): readonly string[] => [...babelAsyncSlots(analyseModule(parseHbc(bytes), { strictEnv: false }))];
const js = (bytes: Uint8Array, skip: readonly string[] = []): string => cachedDecompile(bytes, { resolveV98Ambiguity: true, passes: skip.length > 0 ? { skip } : {} }).code;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;
const RNT = join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc");

test("spec 34 section 5 A1: the real @babel/runtime helper is proved at all five versions (580)", () => {
  for (const v of VERSIONS) assert.equal(slots(hbc("580-babel-async-helper", v)).length, 1, v);
});

test("spec 34 section 5 A2: a look-alike helper (throw->return, then(o, r)) is never proved (581)", () => {
  for (const v of VERSIONS) assert.deepEqual(slots(hbc("581-babel-async-helper-lookalike", v)), [], v);
});

test("spec 34 section 5 A3: both Babel async functions of 580 become `async function` with awaits at v<=96", () => {
  for (const v of ["v84", "v94", "v96"]) {
    const out = js(hbc("580-babel-async-helper", v));
    assert.equal(count(out, /= async function\b/g), 2, v);
    assert.equal(count(out, /\bawait\b/g), 3, v);
    // A generator prints `function* _fnN(` or, anonymous since fn-naming
    // fix1090-1214 (`.name` ""), `function* (`.
    const GEN = /function\* (?:_fn\d+)?\(/g;
    assert.equal(count(out, GEN), 0, v);
    // The un-proved spelling is untouched when the rung is skipped.
    assert.equal(count(js(hbc("580-babel-async-helper", v), ["babel-async"]), GEN), 2, v);
  }
});

test("spec 34 section 5 A4: the look-alike's generators stay generators (581)", () => {
  for (const v of VERSIONS) assert.equal(count(js(hbc("581-babel-async-helper-lookalike", v)), /= async function\b/g), 0, v);
});

test("spec 34 section 5 A5: rn-template's three helper slots are proved and its six async functions recovered", { skip: !existsSync(RNT) }, () => {
  const bytes = readFileSync(RNT);
  assert.equal(slots(bytes).length, 3);
  const out = js(bytes);
  assert.equal(count(out, /\(0, _e\d+_\d+\["default"\]\)\(function\*/g), 0);
  assert.ok(count(out, /async function\b/g) >= 1);
});

test("spec 34 section 3.1 register callee: all six rn-template wrappers recovered, none left behind a register", { skip: !existsSync(RNT) }, () => {
  const out = js(readFileSync(RNT));
  assert.equal(count(out, /\b(r\d+(_\d+)?|\["default"\]\)?)\(function\*/g), 0);
  assert.equal(count(out, /= async function\b/g), 6);
});

test("spec 34 section 3.1 register callee (582): a single reaching copy of the slot or its .default is the helper; a redefined one is not", () => {
  for (const v of ["v84", "v94", "v96"]) {
    const out = js(hbc("582-babel-async-register-callee", v));
    assert.equal(count(out, /= async function\b/g), 4, v);
    assert.equal(count(out, /function\*/g), 1, v);
    assert.equal(count(out, /= yield\b/g), 1, v);
  }
});
