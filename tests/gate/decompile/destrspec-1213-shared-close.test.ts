// destrspec-1213 (docs/specs/passes/16-destructure.md section 8.11): from
// HBC 98 on, two or more per-element defaults in one array pattern, or a
// default plus a rest element, get one abrupt-close try each but share ONE
// close block: every handler `break`s to a tail after the pattern's
// continuation, `if (!done) __hbc_iterClose(it, true); throw e`. The
// `destructure` rung refuses that shape today (section 8.9), leaving the raw
// iterator protocol. Acceptance tests for the 8.11 matcher:
//   841-destructure-defaults-shared-close
//   842-destructure-default-rest-shared-close
//   843-destructure-shared-close-declarations
// A1: at v98/v99 every listed function is recovered, no iterator helper
//    left in its body. A1b (todo): the PENDING ones -- a pattern inside a
//    user try (pc-tracked, section 8.9's refusal) and a default whose
//    staged head copies into a captured slot (`_eN_k = rS`) -- stay raw.
// A2 (passes now, must keep passing): at v98/v99 the decompiled program and
//    the source agree under Node on a driver that makes each `d(tag)`
//    default throw in turn against open and done iterators, so a handler
//    attributed to the wrong element (closing a done iterator, or not
//    closing an open one) shows up as a `return` line diff.
// A3 (passes now, must keep passing): v84-v96 bytecode has no close at all,
//    so section 8.10 keeps every call default there in the raw protocol.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const fixtures: Record<string, string[]> = {
  "841-destructure-defaults-shared-close": ["two", "gap", "three", "later", "throwsFirst", "throwsSecond"],
  "842-destructure-default-rest-shared-close": ["head", "second", "twoThenRest", "throwing"],
  "843-destructure-shared-close-declarations": ["decl", "param", "declRest", "captured", "guarded"],
};

const PENDING = new Set(["throwsFirst", "throwsSecond", "throwing", "guarded", "captured"]);

function dir(fixture: string): string {
  return join(repoRoot(), "tests", "fixtures", "constructs", fixture);
}

function decompiled(fixture: string, v: number): string | null {
  const hbc = join(dir(fixture), `v${v}.hbc`);
  if (!existsSync(hbc)) return null;
  return decompile(new Uint8Array(readFileSync(hbc)), { resolveV98Ambiguity: true }).code;
}

function body(code: string, name: string): string {
  const start = code.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not in the output`);
  return code.slice(start, code.indexOf("\n    }\n", start));
}

/** Runs `program` then a driver that re-points the global `d` to throw on
 *  one tag at a time and calls every function against iterables that are
 *  done after 0..4 steps. */
function drive(program: string, names: string[]): string {
  const lines: string[] = [];
  const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
  const driver = `
    for (const name of ${JSON.stringify(names)}) {
      for (let tag = 1; tag <= 10; tag++) {
        globalThis.d = function (v) { print('d', v); if (v === tag) throw new Error('t' + v); return v; };
        for (let n = 0; n <= 4; n++) {
          try { print(name, tag, n, globalThis[name](logged(n))); } catch (e) { print(name, tag, n, 'threw', e.message); }
        }
      }
    }`;
  runInNewContext(`${program}\n${driver}`, { print });
  return lines.join("\n");
}

for (const [fixture, names] of Object.entries(fixtures)) {
  for (const v of [98, 99]) {
    test(`destrspec-1213 A1: ${fixture} v${v} recovers every shared-close pattern`, (t) => {
      const code = decompiled(fixture, v);
      if (code === null) return t.skip(`v${v} does not compile this fixture`);
      for (const name of names.filter((n) => !PENDING.has(n))) {
        assert.doesNotMatch(body(code, name), /__hbc_iter(Begin|Next|Close)\(/, `${name} still uses the raw iterator protocol`);
      }
    });

    test(`destrspec-1213 A1b: ${fixture} v${v} recovers the pc-tracked and captured-head patterns`, { todo: "pc-tracked shared close / captured staged head (see the 8.11 note)" }, (t) => {
      const code = decompiled(fixture, v);
      if (code === null) return t.skip(`v${v} does not compile this fixture`);
      for (const name of names.filter((n) => PENDING.has(n))) {
        assert.doesNotMatch(body(code, name), /__hbc_iter(Begin|Next|Close)\(/, `${name} still uses the raw iterator protocol`);
      }
    });

    test(`destrspec-1213 A2: ${fixture} v${v} decompiled output closes on throw exactly like the source`, (t) => {
      const code = decompiled(fixture, v);
      if (code === null) return t.skip(`v${v} does not compile this fixture`);
      const source = readFileSync(join(dir(fixture), "source.js"), "utf8");
      const want = drive(source, names);
      assert.match(want, /^return \d+$/m, "the driver reaches a throwing default with the iterator open");
      assert.equal(drive(code, names), want);
    });
  }

  for (const v of [84, 94, 96]) {
    test(`destrspec-1213 A3: ${fixture} v${v} keeps every call default in the raw protocol`, (t) => {
      const code = decompiled(fixture, v);
      if (code === null) return t.skip(`v${v} does not compile this fixture`);
      for (const name of names) assert.match(body(code, name), /__hbc_iterBegin\(/, name);
    });
  }
}
