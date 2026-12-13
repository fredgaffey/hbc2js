// rtres-1213 (round-trip bucket `diff:CreateThis/GetById`, the largest fixable
// passes-on bucket on rn-template-0.72): hermesc lowers `new C(...)` to
// `GetById rP, C, "prototype"; CreateThis rT, rP, C; ... Construct;
// SelectObject`. The triple was folded into `new C(...)` but the prototype
// read was also printed on its own (`C.prototype;`), so the recompile read
// it twice. Fixture 760.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { compileWithHermesc, findHermesc, normaliseModule } from "../../../src/harness/roundtrip.ts";
import { parseHbc } from "../../../src/parse/module.ts";
import { runTier, hbc2jsDecompiler } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";

const FIXTURE = "760-new-prototype-read";
const VERSIONS = [84, 94, 96, 98, 99];
const bytes = (v: number): Uint8Array => new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", FIXTURE, `v${v}.hbc`)));
const code = (v: number): string =>
  decompile(bytes(v), { moduleName: FIXTURE, resolveV98Ambiguity: true }).code;

// The decompiled body of the named function (up to the next sibling `function`).
const body = (out: string, name: string): string => {
  const at = out.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `no function ${name} in:\n${out}`);
  const next = out.indexOf("\n    function ", at + 1);
  return out.slice(at, next < 0 ? undefined : next);
};

test("rtres-1213: a folded `new` does not also print its CreateThis prototype read, at every version", () => {
  for (const v of VERSIONS) {
    const out = code(v);
    for (const fn of ["make", "viaGlobal"]) {
      assert.ok(!/\.prototype\b/.test(body(out, fn)), `v${v} ${fn} still reads .prototype:\n${body(out, fn)}`);
    }
  }
});

test("rtres-1213: `make` and `viaGlobal` recompile to identical normalised bytecode", (t) => {
  for (const v of VERSIONS) {
    const hc = findHermesc(v);
    if (hc === null) return t.skip(`hermesc v${v} not available`);
    const orig = bytes(v);
    const c = compileWithHermesc(hc, code(v), "m.js");
    assert.ok(c.ok, c.ok ? "" : c.error);
    // The decompiled module wraps the global differently, so pair by text:
    // the original function's normalised bytecode must occur in the recompile.
    const want = normaliseModule(parseHbc(orig), { strong: true });
    const got = new Set(normaliseModule(parseHbc(c.bytes), { strong: true }));
    const out = code(v);
    // (`viaGlobal`'s `let r2 = Promise` recompiled with a v84 TDZ
    // `ThrowIfEmpty` until tdzlet-1213 printed it as `var` there.)
    for (const n of ["make", "viaGlobal"]) {
      const m = new RegExp(`// fn#(\\d+) "${n}"`).exec(out);
      assert.ok(m !== null, `v${v}: no header for ${n}`);
      assert.ok(got.has(want[Number(m[1])]!), `v${v} ${n} not round-trip exact`);
    }
  }
});

test("rtres-1213: fixture 760 (incl. the observable-argument twin) is T2 PASS at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIXTURE], versions: VERSIONS });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.results.length >= 5, `only ${report.results.map((r) => r.fixture.name).join(",")} ran`);
});
