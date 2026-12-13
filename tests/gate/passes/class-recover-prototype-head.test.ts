// class-recover must not read the kept `rN = <ctor>.prototype` store as a
// class head (spec 24 section 11, burn 2026-12-13 classgrp2). That store carries
// the class-creation instruction's origin, like the constructor binding; once
// the real head was raised to `class`, the pass's next fixed-point round met
// the prototype store first and refused it -- `group-interrupted` for a derived
// site (no `setPrototypeOf` pair left), `no-members` for a base one. All 36
// `group-interrupted` refusals over the v98/v99 construct builds were this
// phantom, on classes that were in fact recovered. Fixture 830 plus two of the
// fixtures that showed it (33, 78).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const constructs = join(repoRoot(), "tests", "fixtures", "constructs");
const FIXTURE = "830-class-prototype-store-not-a-head";
const run = (fixture: string, v: string, none = false) =>
  decompile(new Uint8Array(readFileSync(join(constructs, fixture, `${v}.hbc`))), { resolveV98Ambiguity: true, passes: none ? { none: true } : {} });
const classRefusals = (diags: readonly { code: string; message: string }[]): string[] =>
  diags.filter((d) => d.code === "W_PASS_ABANDONED" && d.message.startsWith("pass class-recover ")).map((d) => d.message);

for (const v of ["v98", "v99"]) {
  test(`spec 24 section 11: ${FIXTURE} ${v} recovers every class and reports no class-recover refusal`, () => {
    const r = run(FIXTURE, v);
    for (const name of ["Shape", "Square", "Tagged", "Plain"]) assert.match(r.code, new RegExp(`= class ${name}\\b`), `${name} must be raised`);
    assert.deepEqual(classRefusals(r.diagnostics), []);
  });
  for (const fixture of ["33-class-inheritance-super", "78-class-implicit-derived-ctor"]) {
    test(`spec 24 section 11: ${fixture} ${v} has no phantom group-interrupted refusal`, () => {
      const r = run(fixture, v);
      assert.doesNotMatch(r.code, /Object\.setPrototypeOf\(/, "every derived class is recovered");
      assert.deepEqual(classRefusals(r.diagnostics).filter((m) => m.endsWith("group-interrupted")), []);
    });
  }
  for (const none of [true, false]) {
    test(`spec 24 section 11: ${FIXTURE} ${v} --passes=${none ? "none" : "on"} prints expected.txt under Hermes (T2)`, (t) => {
      const vm = findHermesVm(99) ?? findHermesVm(98);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-classgrp2-"));
      try {
        const file = join(tmp, "out.js");
        writeFileSync(file, run(FIXTURE, v, none).code);
        assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(constructs, FIXTURE, "expected.txt"), "utf8"));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
}
void existsSync;
