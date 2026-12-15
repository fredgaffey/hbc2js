// docs/design-async-recovery.md section 7 (AR-L7, asyncrec-trycatch-1214): a
// v>=97 lowered async function whose state machine has handler regions
// around `await` (a source try/catch/finally) is rebuilt as an `async
// function` with real try/catch/finally. Fixtures 1710-1713 (recovered
// shapes) and 1714 (handler structure not proved: the shell stays). Every
// decompile runs under Node against the fixture's expected.txt (Node's own
// output of source.js) at every compiled version.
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
const FIXTURES = ["1710-async-try-catch-await", "1711-async-try-finally-await", "1712-async-try-nested", "1713-async-await-in-handler", "1714-async-try-await-refused", "1715-async-try-throwing-read"];

const cache = new Map<string, string | null>();
const decompiled = (fixture: string, v: number): string | null => {
  const key = `${fixture}@${v}`;
  if (!cache.has(key)) {
    const hbc = join(CONSTRUCTS, fixture, `v${v}.hbc`);
    cache.set(key, existsSync(hbc) ? decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code : null);
  }
  return cache.get(key)!;
};

function runNode(code: string): string {
  const tmp = mkdtempSync(join(tmpdir(), "hbc2js-asyncrec-try-"));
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
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;

for (const fixture of FIXTURES) {
  for (const v of VERSIONS) {
    test(`asyncrec-try ${fixture} v${v}: the decompile reproduces expected.txt under Node`, (t) => {
      const code = decompiled(fixture, v);
      if (code === null) return t.skip(`v${v} not compiled`);
      assert.equal(runNode(code), readFileSync(join(CONSTRUCTS, fixture, "expected.txt"), "utf8"));
    });
  }
}

/** name -> [awaits, `try {` count, `catch (` count, `finally {` count] in the
 *  recovered function at v98/v99. */
const SHAPES: Record<string, Record<string, readonly [number, number, number, number]>> = {
  "1710-async-try-catch-await": { caughtReject: [1, 1, 1, 0], throwAfter: [1, 1, 1, 0], rethrows: [1, 1, 1, 0], afterTry: [2, 1, 1, 0] },
  "1711-async-try-finally-await": { finNormal: [1, 1, 0, 1], finThrow: [1, 1, 0, 1], retInTry: [1, 1, 0, 1], tcf: [1, 2, 1, 1] },
  "1712-async-try-nested": { nested: [1, 2, 2, 0], innerFinally: [2, 2, 1, 1] },
  // A finally holding an await keeps the exact catch+rethrow form (its two
  // copies differ by a register copy), so the await appears twice.
  // Review F1: a throwing global read stays inside the try (finally runs).
  "1715-async-try-throwing-read": { refCatch: [1, 1, 1, 0], refFin: [1, 1, 0, 1], refNested: [1, 2, 1, 1] },
  "1713-async-await-in-handler": { awaitInCatch: [2, 1, 1, 0], awaitInFinally: [3, 1, 1, 0], awaitInFinallyThrow: [3, 1, 1, 0] },
};

for (const v of [98, 99] as const) {
  for (const [fixture, fns] of Object.entries(SHAPES)) {
    test(`asyncrec-try ${fixture} v${v}: every function is an async function with real try/catch/finally around await`, (t) => {
      const code = decompiled(fixture, v);
      if (code === null) return t.skip(`v${v} not compiled`);
      for (const [name, [awaits, trys, catches, finallies]] of Object.entries(fns)) {
        const f = fnText(code, name);
        assert.match(f, new RegExp(`^async function ${name}\\(`));
        for (const bad of ["__hbc_b_spawnAsync", "__hbc_makeGeneratorLowered", "yield", "__pc", "__exc", "done:", "\u0000"]) assert.ok(!f.includes(bad), `${name}: ${JSON.stringify(bad)} left:\n${f}`);
        assert.deepEqual([count(f, /\bawait\b/g), count(f, /\btry \{/g), count(f, /\bcatch \(/g), count(f, /\bfinally \{/g)], [awaits, trys, catches, finallies], `${name}:\n${f}`);
      }
    });
  }

  test(`asyncrec-try 1714 v${v}: a try around await in a loop keeps the shell (AR-L7, never guess)`, (t) => {
    const code = decompiled("1714-async-try-await-refused", v);
    if (code === null) return t.skip(`v${v} not compiled`);
    for (const name of ["loopCatch", "loopFinallyBreak", "catchContinue"]) {
      const f = fnText(code, name);
      assert.match(f, /__hbc_makeGeneratorLowered\(/, `${name} should keep the lowered state machine`);
      assert.doesNotMatch(f, /\bawait (?!__hbc_d\.value)/, `${name} should have no recovered await:\n${f}`);
    }
  });
}
