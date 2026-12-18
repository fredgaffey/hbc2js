// huntq-1214 (targeted miscompile hunt, property-definition opcodes):
// DefineOwnById / PutNewOwnById are [[DefineOwnProperty]]. The emitter printed
// them as `o.k = v` ([[Set]]) for every receiver that was not a
// `{__proto__: P}` literal, which is only equivalent on a fresh `{}` literal.
// A class field (hermesc v98/v99 `DefineOwnById` on `this`) whose name is a
// base-class accessor then ran the base setter, or threw on a getter-only
// accessor. Node-only check: the decompiled output of every version, with
// passes on and with passes off, prints expected.txt.
//   1280-class-field-shadows-base-accessor
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

for (const fixture of ["1280-class-field-shadows-base-accessor"]) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
  for (const v of [84, 94, 96, 98, 99]) {
    for (const none of [false, true]) {
      test(`huntq-1214: ${fixture} v${v}${none ? " --passes=none" : ""} decompiled output prints expected.txt under Node`, (t) => {
        const hbc = join(dir, `v${v}.hbc`);
        if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
        const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, ...(none ? { passes: { none: true } } : {}) }).code;
        const tmp = mkdtempSync(join(tmpdir(), "hbc2js-huntq-1214-"));
        try {
          const shim = join(tmp, "node.js");
          writeFileSync(shim, `globalThis.print = (...a) => console.log(a.map(String).join(" "));\n${code}`);
          assert.equal(execFileSync(process.execPath, [shim], { encoding: "utf8" }), readFileSync(join(dir, "expected.txt"), "utf8"));
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  }
}
