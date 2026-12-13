// Regression-set guard for the clospos redesign (design: burn-1213/design/
// clospos-redesign.md section 3.C item 4; spec33-divergence.md). Passes ON. Must
// PASS on main today and keep passing under design C (clospos, an emitter-level
// closure move, broke 181, 582/spec 34, 260 and spec 33's generator probe).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const dirOf = (f: string): string => join(repoRoot(), "tests", "fixtures", "constructs", f);
const js = (f: string, v: number): string =>
  decompile(new Uint8Array(readFileSync(join(dirOf(f), `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;

for (const v of [98, 99]) {
  test(`clospos guard: 181 v${v} -- class rebuilt, #bump folded into it, #n folded`, () => {
    const on = js("181-private-method-hosted", v);
    assert.match(on, /\n\s+#bump\(a1\) \{/);
    assert.match(on, /\.#bump\(/);
    assert.doesNotMatch(on, /(?:Symbol|__hbc_privName)\("#n"\)/);
    assert.doesNotMatch(on, /(?:Symbol|__hbc_privName)\("Counter"\)/);
  });
}

for (const v of [84, 94, 96, 98, 99]) {
  test(`clospos guard: 582 v${v} -- the helper generator is recovered (function*) and no expression-form stub is left`, () => {
    const on = js("582-babel-async-register-callee", v);
    assert.ok(count(on, /function ?\*/g) >= 1, `v${v}: no function*`);
    if (v <= 96) assert.ok(count(on, /async function/g) >= 4, `v${v}: babel-async wrappers lost`);
    assert.equal(count(on, /= function _fn\d+\([^)]*\) \{[^}]*__hbc_makeGenerator\(/g), 0);
  });

  // NewObjectWithBuffer + PutOwnBySlotIdx (the kind-C fold) exists from v98; v84-v96 build the literal with plain PutById.
  test(`clospos guard: 260 v${v} -- the getter and the asset literal are filled into their object literals`, { skip: v < 98 && "kind-C fold is v98/v99 only" }, () => {
    const on = js("260-literal-slot-fill-in-sequence", v);
    assert.match(on, /\{enumerable: true, get: function \(\) \{/);
    assert.match(on, /\{packaged: true, location: "\/assets\/a", width: 32, scales: \[1\], hash: "abc", fileHashes: \["abc"\]\}/);
  });

  test(`clospos guard: 71 v${v} -- next/put/step stay methods of their returned object literals`, () => {
    const on = js("71-env-slot-captured-index", v);
    for (const m of ["next", "put", "step"]) assert.match(on, new RegExp(`${m}: function ${m}\\(`), `v${v}: ${m}`);
  });

  test(`clospos guard: 1153 v${v} -- off-entry generators and async function are recovered and the probe prints expected.txt`, () => {
    const code = js("1153-spec33-clospos-generator-probe-off-entry", v);
    assert.ok(count(code, /function\s*\*/g) >= 2, "both generators recovered as function*");
    assert.ok(count(code, /async\s+function/g) >= 1, "async function recovered");
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-clospos-guard-"));
    try {
      const shim = join(tmp, "node.js");
      writeFileSync(shim, `globalThis.print = (...a) => console.log(a.map(String).join(" "));\n${code}`);
      assert.equal(execFileSync(process.execPath, [shim], { encoding: "utf8" }), readFileSync(join(dirOf("1153-spec33-clospos-generator-probe-off-entry"), "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
