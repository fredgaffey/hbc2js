// emit-hunt-1214: emitter (not pass) bugs found by adversarial probing of
// src/emit/lower.ts, each reproduced with `--passes=none` as well as with the
// pass pipeline on.
//
// E1 (constructs/1070): `NewObjectWithBufferAndParent` (v98/v99 literal with
// a `__proto__:` entry) was printed as `Object.assign(Object.create(p),
// {...})`. Object.create throws on a primitive parent where the literal just
// ignores it, and Object.assign is a [[Set]] per key, running the parent's
// setters where the literal defines. The literal form `{__proto__: p, ...}`
// has exactly the VM's semantics.
//
// E2 (constructs/1070, adversarial/86): `PutNewOwnById` on a `NewObjectWithParent` object
// (v84-v96 literal with a `__proto__:` entry) or with the key "__proto__"
// (shorthand / method `__proto__`) was printed as `o.k = v` -- a [[Set]] that
// runs an inherited setter or the Object.prototype.__proto__ setter. It is a
// define.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

function dir(fixture: string): string {
  const [tier, name] = fixture.split("/") as [string, string];
  return join(repoRoot(), "tests", "fixtures", tier, name);
}

function run(code: string): string {
  const lines: string[] = [];
  const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
  try {
    runInNewContext(code, { print });
  } catch (e) {
    lines.push(`THREW ${(e as Error).message}`);
  }
  return lines.join("\n") + "\n";
}

for (const fixture of ["constructs/1070-proto-literal-define", "adversarial/86-proto-shorthand-own-key"]) {
  const expected = readFileSync(join(dir(fixture), "expected.txt"), "utf8");
  for (const v of [84, 94, 96, 98, 99]) {
    for (const mode of ["on", "none"] as const) {
      test(`emit-hunt-1214: ${fixture} v${v} passes=${mode} runs like the source`, (t) => {
        const hbc = join(dir(fixture), `v${v}.hbc`);
        if (!existsSync(hbc)) return t.skip(`no v${v}.hbc`);
        const code = decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true, ...(mode === "none" ? { passes: { none: true } } : {}) }).code;
        assert.equal(run(code), expected);
      });
    }
  }
}
