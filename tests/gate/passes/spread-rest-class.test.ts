// docs/specs/passes/17-spread-rest.md §10 — spread-rest-class, the rerun of
// spread-rest after class-recover. Before class-recover a class method is
// still a function expression carrying a `"use strict"` directive in a frame
// that may be sloppy, so the main rung cannot give it a rest parameter; once
// the `class` node exists the member is provably strict and the unchanged
// rule fires. The behavioural tests for fixture 810 live in
// spread-rest.test.ts ("ctorrest-1213").
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { REGISTRY } from "../../../src/passes/registry.ts";

const FIX = "810-class-rest-params";
const bytes = (v: number) => new Uint8Array(readFileSync(join(repoRoot(), "tests/fixtures/constructs", FIX, `v${v}.hbc`)));
const restCopies = (code: string) => (code.match(/(?<!function )__hbc_b_copyRestArgs\(/g) ?? []).length;

test("spread-rest-class is a rerun of spread-rest, after class-recover and before super-call", () => {
  const names = REGISTRY.map((p) => p.name);
  const p = REGISTRY.find((q) => q.name === "spread-rest-class");
  assert.ok(p);
  assert.equal(p.rerunOf, "spread-rest");
  assert.ok(names.indexOf("spread-rest-class") > names.indexOf("class-recover"));
  assert.ok(names.indexOf("spread-rest-class") < names.indexOf("super-call"));
});

test(`${FIX}: class members keep copyRestArgs without the rerun, and lose it with it (v98/v99)`, () => {
  for (const v of [98, 99]) {
    const without = decompile(bytes(v), { moduleName: FIX, passes: { skip: ["spread-rest-class"] } }).code;
    assert.ok(restCopies(without) > 0, `v${v}: fixture no longer needs the rerun:\n${without}`);
    const withRerun = decompile(bytes(v), { moduleName: FIX }).code;
    assert.equal(restCopies(withRerun), 0, `v${v}:\n${withRerun}`);
  }
});
