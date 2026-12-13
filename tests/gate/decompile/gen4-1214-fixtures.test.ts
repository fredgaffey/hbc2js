// gen4-1214 (combined random-program generator): v84-v96 generator bugs.
//   1150-gen-for-in-nested-setup-printed-twice (seeds 214/220): a for-in nested
//     in its setup guard's "still enumerable" arm printed the setup block twice
//     (whole, then trimmed), so the object literal's calls ran twice.
//   1151-gen-yield-in-finally-rethrow (seed 232): try-shape's catch-register
//     liveness walk missed the resume edge after a yield in `finally`, printed
//     `catch { }`, and the generator rethrew a stale register.
// Each fixture's decompiled output, run under Node, must print expected.txt
// (the Node run of source.js; the Hermes VMs v94-v99 agree), with the default
// passes and with every pass off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixtures = ["1150-gen-for-in-nested-setup-printed-twice", "1151-gen-yield-in-finally-rethrow"];
for (const fixture of fixtures) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
  for (const v of [84, 94, 96, 98, 99]) {
    for (const mode of ["passes", "none"] as const) {
      test(`gen4-1214: ${fixture} v${v} (${mode}) prints expected.txt`, (t) => {
        const hbc = join(dir, `v${v}.hbc`);
        if (!existsSync(hbc)) return t.skip(`v${v} does not compile this fixture`);
        const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, passes: mode === "none" ? { none: true } : {} }).code;
        const tmp = mkdtempSync(join(tmpdir(), "hbc2js-gen4-1214-"));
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
