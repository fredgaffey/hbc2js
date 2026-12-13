// Review land14 follow-up E: the unpaired CreateThisForNew lowering read
// `<closure>.prototype` three times (`Object(r.prototype) === r.prototype ?
// r.prototype : Object.prototype`) where the VM reads it once. hermesc only
// emits the unpaired shape for an inlined `new` of a closure it can see, whose
// `prototype` is a non-configurable data property, so the extra reads cannot
// be observed on the VM (Object.defineProperty(F, "prototype", {get}) throws
// "property is not configurable" there); this pins the read count on the
// decompiled text instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const FIXTURES = ["90-inlined-new", "91-inlined-new-derived", "343-private-return-override-stamp", "791-private-name-frozen-stamp", "1201-private-name-register-recycled-across-classes"];

for (const fixture of FIXTURES) {
  for (const version of ["v98", "v99"] as const) {
    test(`unpaired new: ${fixture} ${version} reads .prototype once per CreateThisForNew`, () => {
      const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, `${version}.hbc`)));
      for (const mode of ["none", "on"] as const) {
        const code = decompile(bytes, { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} }).code;
        const lines = code.split("\n").filter((l) => /Object\.create\(Object\(/.test(l));
        for (const l of lines) assert.equal(l.replace(/Object\.prototype/g, "").split(".prototype").length - 1, 1, `${mode}: ${l.trim()}`);
      }
    });
  }
}
