// clospos-1213 (docs/e2e/ROUNDTRIP-RESIDUAL-1213.md cause E): a closure
// created once per activation but NOT in its host's entry block is printed as
// a function expression at its `CreateClosure` site, not as a nested
// declaration hoisted to the top of the host (which recompiles to a
// `CreateClosure` in the prologue). A closure created in the entry block
// keeps the declaration form. Pure decompile, no hermesc.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";

const FIX = "922-closure-expr-position";

for (const v of [84, 94, 96, 98, 99]) {
  test(`clospos-1213: a mid-body closure is an expression at its creation point, an entry closure a declaration (fixture 922, v${v})`, () => {
    const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", FIX, `v${v}.hbc`)));
    const out = decompile(bytes, { moduleName: FIX, resolveV98Ambiguity: true }).code;
    // The inner `probe` (created after the try) is an expression, so no
    // declaration of it precedes the try in the outer probe's body.
    const outer = /^\s*function probe\(\) \{\n\s*\/\/ fn#(\d+) "probe"/m.exec(out);
    assert.ok(outer !== null, `v${v}: outer probe is not a hoisted declaration:\n${out}`);
    const decls = [...out.matchAll(/^\s*function \w+\(\) \{\n\s*\/\/ fn#(\d+) "probe"/gm)];
    assert.equal(decls.length, 1, `v${v}: inner probe still a hoisted declaration:\n${out}`);
    const inner = [...out.matchAll(/= function \w*\s*\(\) \{\n\s*\/\/ fn#(\d+) "probe"/g)];
    assert.equal(inner.length, 1, `v${v}: inner probe not printed as an expression:\n${out}`);
    // ...and that expression stands after the try, where the bytecode made it.
    assert.ok(out.indexOf("catch") < inner[0]!.index, `v${v}: expression is not after the try`);
  });
}
