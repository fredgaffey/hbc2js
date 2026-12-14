// docs/design-async-recovery.md (hub-asyncrec-1214): async-recovery rebuilds a
// v>=97 lowered async function (spec 37's analysis + rebuild) into an `async
// function` with `await`, and falls back to the BUGS export-boot L1 shell
// whenever it is unsure. Fixtures 1700 (recovered shapes) and 1701 (shapes
// the prototype must refuse). Every decompile is run under Node against the
// fixture's expected.txt (Node's own output of source.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const VERSIONS = [84, 94, 96, 98, 99] as const;

const decompiled = (fixture: string, v: number): string | null => {
  const hbc = join(CONSTRUCTS, fixture, `v${v}.hbc`);
  if (!existsSync(hbc)) return null;
  return decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code;
};

function runNode(code: string): string {
  const tmp = mkdtempSync(join(tmpdir(), "hbc2js-asyncrec-"));
  try {
    const file = join(tmp, "out.js");
    writeFileSync(file, `globalThis.print ??= (...a) => console.log(...a);\n${code}`);
    return execFileSync(process.execPath, [file], { encoding: "utf8" });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The text of the function declaration `name` in `code` (balanced braces). */
function fnText(code: string, name: string): string {
  const at = code.search(new RegExp(`(async )?function ${name}\\(`));
  assert.ok(at >= 0, `no function ${name}`);
  let depth = 0;
  for (let i = code.indexOf("{", at); i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(at, i + 1);
  }
  return code.slice(at);
}

for (const fixture of ["1700-async-lowered-recover", "1701-async-lowered-fallback", "27-async-await-basic", "28-async-await-error"]) {
  for (const v of VERSIONS) {
    test(`asyncrec ${fixture} v${v}: the decompile reproduces expected.txt under Node`, (t) => {
      const code = decompiled(fixture, v);
      if (code === null) return t.skip(`v${v} not compiled`);
      assert.equal(runNode(code), readFileSync(join(CONSTRUCTS, fixture, "expected.txt"), "utf8"));
    });
  }
}

for (const v of [98, 99] as const) {
  test(`asyncrec 1700 v${v}: every async function is rebuilt with await, no driver, no state machine`, (t) => {
    const code = decompiled("1700-async-lowered-recover", v);
    if (code === null) return t.skip(`v${v} not compiled`);
    const awaits: Record<string, number> = { withParams: 1, branchy: 1, loopy: 1, rejects: 1, plainValue: 2 };
    for (const [name, n] of Object.entries(awaits)) {
      const f = fnText(code, name);
      assert.match(f, new RegExp(`async function ${name}\\(`));
      for (const bad of ["__hbc_b_spawnAsync", "__hbc_makeGeneratorLowered", "yield", "__pc", "done:"]) assert.ok(!f.includes(bad), `${name}: ${bad} left:\n${f}`);
      assert.equal((f.match(/\bawait\b/g) ?? []).length, n, `${name} awaits:\n${f}`);
    }
    // An await-less async function has no dispatch (spec 37 analyse refuses
    // protocol-shape "no index-slot read"): it keeps the shell, still async.
    assert.match(fnText(code, "noAwait"), /async function noAwait\([\s\S]*__hbc_b_spawnAsync/);
  });

  test(`asyncrec 27 v${v}: sequence is rebuilt with three awaits`, (t) => {
    const code = decompiled("27-async-await-basic", v);
    if (code === null) return t.skip(`v${v} not compiled`);
    const f = fnText(code, "sequence");
    assert.ok(!f.includes("__hbc_"), f);
    assert.equal((f.match(/\bawait\b/g) ?? []).length, 3, f);
  });

  test(`asyncrec 1701 v${v}: this/arguments, closures and defaults keep the shell (fall back, never guess)`, (t) => {
    const code = decompiled("1701-async-lowered-fallback", v);
    if (code === null) return t.skip(`v${v} not compiled`);
    // try/catch and try/finally around await are recovered since AR-L7
    // (asyncrec-trycatch-1214, fixtures 1710-1714).
    for (const name of ["caught", "fin"]) assert.match(fnText(code, name), new RegExp(`^async function ${name}\\([\\s\\S]*try \\{[\\s\\S]*await (?!__hbc_d)`), name);
    for (const name of ["closure", "defaults"]) {
      const f = fnText(code, name);
      assert.match(f, /__hbc_makeGeneratorLowered\(/, `${name} should keep the lowered state machine`);
      assert.doesNotMatch(f, /\bawait (?!__hbc_d\.value)/, `${name} should have no recovered await:\n${f}`);
    }
  });
}
