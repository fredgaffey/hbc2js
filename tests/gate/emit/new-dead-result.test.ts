// A `new F()` whose result is discarded (`new F();` as a statement): hermesc
// drops the pure `SelectObject` but keeps the effectful `CreateThis[ForNew]`
// (it reads F.prototype), so the triple has no SelectObject to key on. The
// planner must still pair the CreateThis with its Construct: lowered on its
// own it printed `Object.create(Object(__t = F.prototype) === __t ? ... )`
// ahead of `new F();`, a second F.prototype read the source never makes,
// and reported W_UNPAIRED_NEW (docs/specs/emit -- spec section 7.5).
// Fixtures 1310 (non-constructible method, `new o.m()` throws) and 1501
// (refused generator, `new complex()` throws) are the measured shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";

for (const fixture of ["1310-method-not-constructible", "1501-gen-refused-still-generator"]) {
  for (const v of ["v84", "v94", "v96", "v98", "v99"]) {
    test(`new-dead-result: ${fixture} ${v} -- a discarded new pairs its CreateThis (no W_UNPAIRED_NEW, no second prototype read)`, () => {
      const r = decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests/fixtures/constructs", fixture, `${v}.hbc`))));
      assert.deepEqual(r.diagnostics.filter((d) => d.code === "W_UNPAIRED_NEW").map((d) => d.message), []);
      assert.doesNotMatch(r.code, /Object\.create\((Object\(__t = |typeof )/);
      // v84-v96 read `F.prototype` by hand ahead of `CreateThis`; that read
      // folds into the `new` too (the rtres-1213 rule), not left bare.
      assert.doesNotMatch(r.code, /^\s*\w+\.prototype;$/m);
      assert.match(r.code, /\bnew \w+(\.\w+)?\(\);/);
    });
  }
}
