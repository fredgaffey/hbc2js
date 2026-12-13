// classbase-1213 (spec 24 section 12): acceptance for lifting `no-members` on
// BASE classes (static-only and constructor-only), with private-fields picking
// the class that owns each private name. The design and its pure helpers
// (tests/gate/passes/classbase-1213-helpers.test.ts) landed first as `todo`;
// classbase2-1213 wired them and dropped the `todo` options.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import { repoRoot } from "../../support/paths.ts";

const dirOf = (f: string): string => join(repoRoot(), "tests", "fixtures", "constructs", f);
const js = (f: string, v: string, none = false): string =>
  decompile(new Uint8Array(readFileSync(join(dirOf(f), `${v}.hbc`))), { resolveV98Ambiguity: true, passes: none ? { none: true } : {} }).code;

const F67 = "67-class-static-and-new";
const F81 = "81-derived-ctor-private-fields";
const F890 = "890-base-classes-private-owner";

for (const v of ["v98", "v99"]) {
  test(`spec 24 section 12: ${F67} ${v} raises the static-only base classes`, () => {
    const out = js(F67, v);
    assert.match(out, /class Base \{/);
    assert.match(out, /static make\(/);
    assert.match(out, /class Super \{/);
    assert.match(out, /class Sub extends /);
    assert.doesNotMatch(out, /Object\.defineProperty\(/, "every static moves into its class body");
    assert.doesNotMatch(out, /function (Base|Super)\(/);
  });

  test(`spec 24 section 12: ${F81} ${v} raises the bare base class A and still folds B's #x`, () => {
    const out = js(F81, v);
    assert.match(out, /class A \{/);
    assert.doesNotMatch(out, /function A\(/);
    assert.match(out, /class B extends /);
    assert.match(out, /#x = 1;/);
    assert.match(out, /this\.#x/);
    assert.doesNotMatch(out, /__hbc_privName\("#x"\)/, "#x must still fold with two classes in the frame");
  });

  test(`spec 24 section 12: ${F890} ${v} raises all four base classes and folds by owner`, () => {
    const out = js(F890, v);
    for (const name of ["Plain", "Counter", "Tools", "Box"]) assert.match(out, new RegExp(`class ${name} \\{`), `${name} must be raised`);
    assert.match(out, /static twice\(/);
    assert.doesNotMatch(out, /Object\.defineProperty\(/);
    assert.doesNotMatch(out, /function (Plain|Tools)\(/);
    // Box owns #v; its constructor installs it and nothing outside Box reads it.
    assert.match(out, /this\.#v/);
    assert.doesNotMatch(out, /__hbc_privName\("#v"\)/);
    // Counter owns #n, but hermesc inlined `new Counter()` into the frame
    // (`__hbc_privAdd(create, r4, 0)`), so R-PF1 must still refuse it.
    assert.match(out, /__hbc_privName\("#n"\)/);
  });

  for (const f of [F67, F81, F890]) {
    for (const none of [true, false]) {
      test(`spec 24 section 12: ${f} ${v} --passes=${none ? "none" : "on"} prints expected.txt under Hermes (T2)`, (t) => {
        const vm = findHermesVm(99) ?? findHermesVm(98);
        if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
        if (!existsSync(join(dirOf(f), `${v}.hbc`))) return t.skip(`${v} not built`);
        const tmp = mkdtempSync(join(tmpdir(), "hbc2js-classbase-"));
        try {
          const file = join(tmp, "out.js");
          writeFileSync(file, js(f, v, none));
          assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(dirOf(f), "expected.txt"), "utf8"));
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  }
}
