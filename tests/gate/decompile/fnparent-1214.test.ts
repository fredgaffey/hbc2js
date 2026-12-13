// fnparent-1214 (the hunt5-1214 open row): `NewObjectWithParent` takes a
// FUNCTION parent as the prototype too -- the VM's rule is "is an object",
// and functions are objects; null gives a null prototype and any other
// primitive Object.prototype. The lowering's guard once read
// `typeof p === "object"` only, so a function parent became Object.prototype.
// Each fixture's decompiled output, run under Node, must print expected.txt
// (the Node run of source.js, which the Hermes VMs v94-v99 agree with), with
// the default passes and with every pass off.
//   1043-literal-function-parent   `{__proto__: F, x}` (v84-v96 NewObjectWithParent)
//   1044-ctor-function-prototype   a base class constructed with a new.target
//                                  whose `prototype` is a function (v98/v99)
// The guard text is shared by ctor-this and inline-new; 1044 also checks that
// ctor-this still recovers `this` from the widened guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixtures = ["1043-literal-function-parent", "1044-ctor-function-prototype"];
for (const fixture of fixtures) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
  for (const v of [84, 94, 96, 98, 99]) {
    for (const mode of ["passes", "none"] as const) {
      test(`fnparent-1214: ${fixture} v${v} (${mode}) prints expected.txt`, (t) => {
        const hbc = join(dir, `v${v}.hbc`);
        if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
        const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} }).code;
        if (fixture === "1044-ctor-function-prototype" && mode === "passes") {
          assert.ok(!code.includes("Object.create("), `ctor-this should recover \`this\`:\n${code}`);
        }
        const tmp = mkdtempSync(join(tmpdir(), "hbc2js-fnparent-1214-"));
        try {
          const file = join(tmp, "out.js");
          writeFileSync(file, `globalThis.print = (...a) => console.log(a.map(String).join(" "));\n${code}`);
          let got: string;
          try {
            got = execFileSync(process.execPath, [file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          } catch (e) {
            got = String((e as { stdout?: string }).stdout ?? "") + String((e as { stderr?: string }).stderr ?? "");
          }
          assert.equal(got, readFileSync(join(dir, "expected.txt"), "utf8"));
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  }
}
