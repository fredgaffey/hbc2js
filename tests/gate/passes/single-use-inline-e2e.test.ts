// ACCEPTANCE (end to end): rung `single-use-inline` (stage B) together with
// public-fields' inert-store prefix -- design single-use-register-inliner
// P1. Constructs 1811 / 480 / 1813 lift their register-carried first field
// at v98 and v99. Step 0 text (after private-fields + global-var-read, before
// this rung), pinned so a drift in the upstream shape is visible:
//   1811 C:       seed; let r3 = globalThis; let r5 = note; let r1 = undefined;
//                 this.first = r5("first", 1); this.second = note("second", 3);
//                 r5 = log; r3 = r5.push("ctor");
//   480 Ordered:  seed; let r3 = globalThis; let r5 = note; let r1 = undefined;
//                 this.first = r5("first", 1); r5 = note; r3 = r5("second", 2);
//                 this.#t = r3;
//   1813 P:       seed; let r2 = ns.X; r2 = new r2(); this.e = r2; this.now = 5;
// Behaviour preservation is T2 on the same constructs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const js = (fixture: string, v: number, skip?: readonly string[]): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, `v${v}.hbc`))), { resolveV98Ambiguity: true, passes: skip === undefined ? {} : { skip } }).code;

// Every rung from public-fields on, so the text is what single-use-inline sees.
const LATE = ["single-use-inline", "public-fields", "method-read", "jsx-recover", "object-literal-arg", "label-clean-late", "fn-naming", "closure-inline", "reg-split", "web-dead-store", "closure-naming", "var-naming", "value-join"];

test("single-use-inline step 0: the pre-rung constructor text is the shape the rung was designed on (v99)", () => {
  const c = js("1811-public-field-decl-nonconst-order-method", 99, LATE);
  assert.match(c, /let r5 = note;\n\s*let r1 = undefined;\n\s*this\.first = r5\("first", 1\);/);
  const o = js("480-private-field-ctor-local-init", 99, LATE);
  assert.match(o, /this\.first = r5\("first", 1\);\n\s*r5 = note;\n\s*r3 = r5\("second", 2\);\n\s*this\.#t = r3;/);
  const p = js("1813-public-field-decl-ctor-local-method", 99, LATE);
  assert.match(p, /let r2 = ns\.X;\n\s*r2 = new r2\(\);\n\s*this\.e = r2;/);
});

for (const v of [98, 99]) {
  test(`single-use-inline P1: 1811 / 480 / 1813 lift the register-carried first field (v${v})`, () => {
    const c = js("1811-public-field-decl-nonconst-order-method", v);
    assert.match(c, /^ {2}first = note\("first", 1\);$/m);
    assert.doesNotMatch(c, /getOwnPropertyDescriptors/);
    const o = js("480-private-field-ctor-local-init", v);
    assert.match(o, /^ {2}first = note\("first", 1\);$/m);
    const p = js("1813-public-field-decl-ctor-local-method", v);
    assert.match(p, /^ {2}e = new (ns\.X|\(ns\.X\))\(\);$/m);
    assert.match(p, /this\.now = 5;/);
  });
}

for (const v of [98, 99]) {
  test(`single-use-inline P2 / N2 / N13 constructs 1834-1838 (v${v})`, () => {
    assert.match(js("1834-single-use-ctor-member-callee", v), /= \(0, o\.m\)\(\);/, "P2: a member callee keeps this === undefined");
    assert.doesNotMatch(js("1834-single-use-ctor-member-callee", v), /[^(]o\.m\(\)/);
    assert.match(js("1837-single-use-ctor-impure-cross", v), /= o\.g;\n\s*let \w+ = side\(\);/, "N2: never moved past the call");
    assert.match(js("1838-single-use-ctor-throwing-getter", v), /= o\.g;\n\s*let \w+ = log\.push\("b"\);/, "C3: the getter stays before the push");
    const n13 = js("1836-single-use-ctor-live-after", v);
    assert.match(n13, /= o\.g;/, "N13: read again on the normal path, never folded");
  });
}

for (const v of [98, 99]) {
  test(`single-use-inline review fixes: constructs 1960-1965 keep their guarded shapes (v${v})`, () => {
    assert.doesNotMatch(js("1962-single-use-ctor-overwrite-global", v), /^\s*note = /m, "B1: the global is never assigned");
    assert.match(js("1962-single-use-ctor-overwrite-global", v), /note\(1\)\(2\)/);
    assert.doesNotMatch(js("1963-single-use-ctor-optional-chain-base", v), /\?\.a\.c/, "B2: never one longer optional chain");
    assert.doesNotMatch(js("1964-single-use-ctor-indirect-eval", v), /[^.\w]eval\(/, "B3: never a direct eval");
  });
}
