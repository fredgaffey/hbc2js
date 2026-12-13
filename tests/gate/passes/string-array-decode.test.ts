// string-array-decode acceptance (docs/specs/passes/36-string-array-decode.md,
// ladder §5.5). The decoder core is tested in string-array-decode-decoders.test.ts;
// the MATCHER (bytecode shape -> StringArrayFamily) is not written yet. The
// skipped tests below are the compute lane's queue: each needs whole-fixture
// decompiles of the `.obf` variants at every version (and the PL-06 catalogue
// row), which the low-compute lane may not run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { OBF_BASE64_ALPHABET } from "../../../src/passes/string-array-decode/decoders.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const obfSources = (): string[] =>
  readdirSync(CONSTRUCTS).filter((d) => existsSync(join(CONSTRUCTS, d, "source.obf.js"))).sort();

// Cheap, source-level check that the whitelisted family (spec 36 §3) is the
// one the committed `.obf` variants actually carry: same alphabet, rc4 key
// schedule, index-keyed cache reset on array-head change, push/shift rotation.
test("spec 36: every .obf source carries the whitelisted rc4 accessor family", () => {
  const dirs = obfSources();
  assert.ok(dirs.length >= 50, `expected the ~52 .obf variants, found ${dirs.length}`);
  for (const d of dirs) {
    const src = readFileSync(join(CONSTRUCTS, d, "source.obf.js"), "utf8");
    assert.ok(src.includes(`'${OBF_BASE64_ALPHABET}'`), `${d}: base64 alphabet`);
    assert.ok(src.includes("decodeURIComponent("), `${d}: percent/UTF-8 step`);
    assert.ok(/\['push'\]\(_0x[0-9a-f]+\['shift'\]\(\)\)/.test(src), `${d}: push/shift rotation`);
    assert.ok(/parseInt\(_0x[0-9a-f]+\(0x[0-9a-f]+, '/.test(src), `${d}: parseInt(acc(i, key)) check terms`);
  }
});

const SKIP_MATCHER = "matcher exists (match.ts; string-array-decode-match.test.ts covers 4 fixtures at v94/v99); the every-variant, every-version sweep needs whole .obf decompiles at 84-99 (compute lane), spec 36 §4";

test("spec 36 §4: matcher recognises array fn + rotation IIFE + accessor in every .obf variant (v84..v99)", { skip: SKIP_MATCHER }, () => {
  // For each obfSources() dir and version: decompile vNN.obf.hbc, run the
  // matcher, expect exactly one StringArrayFamily with encoding "rc4", a
  // check-form rotation, and array length equal to the source literal's.
});

test("spec 36 §4: resolveStringArray on the extracted family reports the same rotation at every version", { skip: SKIP_MATCHER }, () => {
  // Rotation is a property of the source, not of hermesc: all five versions
  // must agree, and must agree with running source.obf.js's prelude under the
  // offline oracle described in spec 36 §6 (evidence only, never in-process).
});

test("spec 36 §5: with the pass on, 22-nested-closures-counters.obf prints its literals ('c2:', 'acc:') instead of accessor calls", { skip: SKIP_MATCHER }, () => {});

test("spec 36 §5: every decoded site keeps the gate verdict PASS (PL-09) and a second run rewrites nothing (PL-08)", { skip: SKIP_MATCHER }, () => {});

test("spec 36 §7: a shadowed parseInt / reassigned accessor / non-literal array refuses the family", { skip: SKIP_MATCHER }, () => {});

test("spec 36 §8: catalogue row R20 (PL-06) confirmed at 94 and 99 before registration", { skip: "row needs the 94/99 bytecode-shape evidence from the matcher run; PL-06 refuses the rung until then" }, () => {});
