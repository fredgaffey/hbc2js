// hunt5-1214 (adversarial expression-pass hunt): object-literal key and
// parent semantics. Each fixture's decompiled output, run under Node, must
// print expected.txt (the Node run of source.js, which the Hermes VM agrees
// with), with the default passes and with every pass off (the lowering alone).
//   1040-literal-parent-define  `{__proto__: P, a: x}` defines `a`; P's
//                               setters never run, a function P is a parent
//   1041-literal-proto-own-key  `{__proto__() {}}` / `{["__proto__"]: v}` own key
//   1042-literal-negzero-key    key -0 is "0"
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixtures = ["1040-literal-parent-define", "1041-literal-proto-own-key", "1042-literal-negzero-key"];
for (const fixture of fixtures) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
  for (const v of [84, 94, 96, 98, 99]) {
    for (const mode of ["passes", "none"] as const) {
      test(`hunt5-1214: ${fixture} v${v} (${mode}) prints expected.txt`, (t) => {
        const hbc = join(dir, `v${v}.hbc`);
        if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
        // hermesc v84 itself lowers `{__proto__() {}}` and `{__proto__}` as
        // NewObjectWithParent (a prototype set); the decompile is faithful to that.
        if (v === 84 && fixture === "1041-literal-proto-own-key") return t.skip("hermesc v84 compiles these keys as a parent");
        const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} }).code;
        const tmp = mkdtempSync(join(tmpdir(), "hbc2js-hunt5-1214-"));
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
