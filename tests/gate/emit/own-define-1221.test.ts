// findings row 18 / docs/BUGS.md "spec 27 section 9.5, premise A-PROTO"
// (putown-define-1221). An object or array literal's element stores
// (`PutOwnByIndex`, `DefineOwnInDenseArray`, `PutOwnByVal` on a fresh array or
// with a static key, `PutNewOwnById`, `PutOwnBySlotIdx`) are own DATA DEFINES
// in the VM: an accessor for the same key on Array.prototype/Object.prototype
// never runs. An unfolded store printed as `o[k] = v` is a [[Set]] that runs
// it. The VM on the original bytecode is the reference (D14), at
// `--passes=none` and with passes on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { findAllHermesVms, runHermes } from "../../../src/harness/hermes-vm.ts";
import { helperPrelude } from "../../../src/runtime/helpers.ts";
import { repoRoot } from "../../support/paths.ts";

const C = join(repoRoot(), "tests", "fixtures", "constructs");
const FIXTURES = ["932-iife-fresh-array-proto-setter", "1976-objlit-fresh-object-proto-setter", "1977-array-spread-tail-proto-setter"];

for (const fx of FIXTURES) {
  for (const mode of ["none", "on"] as const) {
    test(`own define: ${fx} at --passes=${mode} prints the VM's output at every version with a VM`, (t) => {
      const expected = readFileSync(join(C, fx, "expected.txt"), "utf8");
      let ran = 0;
      for (const vm of findAllHermesVms()) {
        const hbc = join(C, fx, `v${vm.hbcVersion}.hbc`);
        if (!existsSync(hbc)) continue;
        const code = decompile(readFileSync(hbc), mode === "none" ? { passes: { none: true } } : {}).code;
        const dir = mkdtempSync(join(tmpdir(), "hbc2js-owndef-"));
        try {
          const file = join(dir, "out.js");
          writeFileSync(file, code);
          const r = runHermes(vm.path, file, { timeout: 30000, bytecode: false });
          assert.equal(r.stdout, expected, `v${vm.hbcVersion} ${mode}: ${r.stderr.slice(0, 200)}`);
          ran++;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      if (ran === 0) t.diagnostic("no Hermes VM installed: run check skipped");
    });
  }
}

test("own define: a folded literal keeps its literal text and pulls in no helper (932 v99, passes on)", () => {
  const code = decompile(readFileSync(join(C, FIXTURES[0]!, "v99.hbc"))).code;
  assert.doesNotMatch(code, /__hbc_defineOwn/);
  assert.match(code, /= \[function x\(\)/);
});

test("own define: --passes=none prints the define helper for an unfolded element store (932 v99)", () => {
  const code = decompile(readFileSync(join(C, FIXTURES[0]!, "v99.hbc")), { passes: { none: true } }).code;
  assert.match(code, /__hbc_defineOwn\(\w+, 0, /);
  assert.match(code, /__hbc_defineOwn\(\w+, 1, /);
  assert.doesNotMatch(code, /\w+\[[01]\] = /);
  assert.match(code, /var __hbc_defineOwn = /);
});

test("own define: the helper defines an own enumerable writable configurable data property and returns the value, ignoring patched intrinsics", () => {
  const src = helperPrelude(["__hbc_defineOwn"]).code;
  const out = runInNewContext(`${src}
    var log = [];
    Object.defineProperty(Array.prototype, "0", { configurable: true, set: function (v) { log.push("set0"); } });
    Object.defineProperty(Object.prototype, "k", { configurable: true, set: function (v) { log.push("setk"); } });
    Object.defineProperty(Object.prototype, "get", { configurable: true, get: function () { log.push("get"); return undefined; } });
    Object.prototype.set = function () {};
    var od = Object.defineProperty;
    Object.defineProperty = function () { log.push("patched"); };
    var a = new Array(1), o = {};
    var r = __hbc_defineOwn(a, 0, 7);
    __hbc_defineOwn(o, "k", 8);
    Object.defineProperty = od;
    delete Object.prototype.get; delete Object.prototype.set; delete Object.prototype.k; delete Array.prototype[0];
    var d = Object.getOwnPropertyDescriptor(a, 0), e = Object.getOwnPropertyDescriptor(o, "k");
    JSON.stringify([r, log, d, e]);`);
  assert.equal(out, JSON.stringify([7, [], { value: 7, writable: true, enumerable: true, configurable: true }, { value: 8, writable: true, enumerable: true, configurable: true }]));
});

test("own define: a define inside a v<=96 generator frame factory (lowered without its own emitOne) still pulls in the helper (constructs/26)", () => {
  for (const v of ["v94", "v96"]) {
    const code = decompile(readFileSync(join(C, "26-infinite-generator-take", `${v}.hbc`))).code;
    assert.match(code, /__hbc_defineOwn\(/, `${v}: fixture shape changed under this test`);
    assert.match(code, /var __hbc_defineOwn = /, `${v}: helper referenced but not emitted`);
  }
});
