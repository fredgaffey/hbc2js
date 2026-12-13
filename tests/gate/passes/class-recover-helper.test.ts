// class-recover on derived classes defined inside a helper function (spec 24
// section 10, burn 2026-12-13 classgrp). Fixture 800: the superclass comes from
// a parameter, a local, and a module binding, and one class (`Bare`) has a
// constructor and nothing else. Before section 10 that last group was refused
// `no-members` and stayed `function Bare` + an `Object.setPrototypeOf` pair.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const FIXTURE = "800-class-in-helper-recover";
const dir = join(repoRoot(), "tests", "fixtures", "constructs", FIXTURE);
const js = (v: string, none = false): string =>
  decompile(new Uint8Array(readFileSync(join(dir, `${v}.hbc`))), { resolveV98Ambiguity: true, passes: none ? { none: true } : {} }).code;

for (const v of ["v98", "v99"]) {
  test(`spec 24 section 10: ${FIXTURE} ${v} recovers every helper-scoped derived class, constructor-only included`, () => {
    const out = js(v);
    for (const name of ["FromParam", "FromLocal", "FromModule", "Bare"]) {
      assert.match(out, new RegExp(`class ${name} extends `), `${name} must be raised to class syntax`);
    }
    assert.doesNotMatch(out, /Object\.setPrototypeOf\(/, "no prototype link may survive");
    assert.doesNotMatch(out, /function Bare\(/, "the constructor declaration moves into the class body");
  });
  for (const none of [true, false]) {
    test(`spec 24 section 10: ${FIXTURE} ${v} --passes=${none ? "none" : "on"} prints expected.txt under Hermes (T2)`, (t) => {
      const vm = findHermesVm(99) ?? findHermesVm(98);
      if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
      if (!existsSync(join(dir, `${v}.hbc`))) return t.skip(`${v} not built`);
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-classgrp-"));
      try {
        const file = join(tmp, "out.js");
        writeFileSync(file, js(v, none));
        assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
}
