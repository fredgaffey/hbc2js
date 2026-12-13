// rtclass-1213 (docs/e2e/ROUNDTRIP-RESIDUAL-1213.md): acceptance tests for
// the top fixable causes behind the passes-on round-trip buckets
// `diff:LoadConst(operand)`, `diff:LoadParam/LoadConst`,
// `diff:LoadConst/GetGlobalObject` and `diff:LoadConst/CreateClosure` on
// rn-template-0.72. Each pins one fixture function to round-trip identity
// (decompile -> hermesc -O -> same normalised bytecode). They are `todo`
// until the fixes land: the causes are classified, not fixed yet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { compileWithHermesc, findHermesc, normaliseModule } from "../../../src/harness/roundtrip.ts";
import { parseHbc } from "../../../src/parse/module.ts";

const ALL = [84, 94, 96, 98, 99];

/** Every named function must occur, by normalised text, in the recompile
 *  (the decompiled module wraps the global differently, so pair by text,
 *  as tests/gate/emit/rtres-1213-new-prototype-read.test.ts does). */
function assertRoundTrip(fixture: string, names: readonly string[], versions: readonly number[], skip: (why: string) => void): void {
  for (const v of versions) {
    const hc = findHermesc(v);
    if (hc === null) return skip(`hermesc v${v} not available`);
    const orig = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, `v${v}.hbc`)));
    const out = decompile(orig, { moduleName: fixture, resolveV98Ambiguity: true }).code;
    const c = compileWithHermesc(hc, out, "m.js");
    assert.ok(c.ok, c.ok ? "" : c.error);
    const want = normaliseModule(parseHbc(orig), { strong: true });
    const got = new Set(normaliseModule(parseHbc(c.bytes), { strong: true }));
    for (const n of names) {
      const m = new RegExp(`// fn#(\\d+) "${n}"`).exec(out);
      assert.ok(m !== null, `v${v}: no header for ${n}`);
      assert.ok(got.has(want[Number(m[1])]!), `v${v} ${fixture} ${n} not round-trip exact`);
    }
  }
}

test("rtclass-1213 cause A: Inc/Dec print as `++`/`--`, not a typeof-bigint conditional (fixture 920)", { todo: "fix not implemented: src/emit/lower.ts Inc/Dec" }, (t) => {
  assertRoundTrip("920-inc-bigint-guard", ["bump", "pre", "down"], [94, 96, 98, 99], (w) => t.skip(w));
});

test("rtclass-1213 cause B: a call with an impure callee and undefined `this` is a plain call (fixture 921)", (t) => {
  assertRoundTrip("921-apply-impure-callee", ["viaArg"], ALL, (w) => t.skip(w));
  assertRoundTrip("921-apply-impure-callee", ["run"], [94, 96, 98, 99], (w) => t.skip(w));
});

test("rtclass-1213 fixture 921 v84 `run`: the parameter copy `let r3 = a2;` recompiles with a ThrowIfEmpty", { todo: "separate cause: v84 hermesc TDZ-checks the kept `let` copy of a parameter; the call itself fuses (cause B)" }, (t) => {
  assertRoundTrip("921-apply-impure-callee", ["run"], [84], (w) => t.skip(w));
});

test("rtclass-1213 cause E: a closure rebinding the function's own name is created at its original position (fixture 922)", { todo: "fix not implemented: nested-closure declaration hoisting" }, (t) => {
  assertRoundTrip("922-closure-expr-position", ["probe"], ALL, (w) => t.skip(w));
});
