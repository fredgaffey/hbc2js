// fix1804-1214 (fixtures 1804, 1850): hermesc inlines a class constructor into
// its `new C()` caller, so each non-capturing field-initialiser closure is
// created in BOTH functions. It used to stay a module-level orphan, one
// `function _fn2(){}` shared by every site: `.name` was `_fn2` (not the field
// key) and `new C().f === new C().f`. The decompiled output must print
// expected.txt (node vm context); under `--passes none`, which never recovers
// names, the per-execution identity must still hold.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const run = (code: string): string => {
  const lines: string[] = [];
  const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
  runInNewContext(code, { print });
  return lines.join("\n") + "\n";
};
for (const fixture of ["1804-public-field-decl-fn-name", "1850-class-field-closure-identity-inlined-ctor", "1851-field-class-methods-statics-inlined-ctor", "1852-field-class-extends-inlined-ctor"]) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
  for (const v of [98, 99]) {
    const bytes = (): Uint8Array => new Uint8Array(readFileSync(join(dir, `v${v}.hbc`)));
    test(`fix1804-1214: ${fixture} v${v} decompiled prints expected.txt`, () => {
      const code = decompile(bytes(), { resolveV98Ambiguity: true }).code;
      assert.doesNotMatch(code, /orphan: no closure creation site/);
      assert.equal(run(code), readFileSync(join(dir, "expected.txt"), "utf8"));
    });
  }
}
for (const v of [98, 99]) {
  test(`fix1804-1214: 1850 v${v} --passes none keeps per-construction closure identity`, () => {
    const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1850-class-field-closure-identity-inlined-ctor");
    const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true, passes: { none: true } }).code;
    assert.match(run(code), /^false false /);
  });
}
for (const v of [98, 99]) {
  test(`fix1804-1214: 1852 v${v} -- class C keeps .name "C" (its declaration sits in the env IIFE; the source trace compares globals' constructor names)`, () => {
    const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1852-field-class-extends-inlined-ctor");
    const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
    assert.equal(run(`${code}\nprint(Object.getPrototypeOf(a).constructor.name, Object.getPrototypeOf(b).constructor.name);`).split("\n").at(-2), "C C");
  });
}
