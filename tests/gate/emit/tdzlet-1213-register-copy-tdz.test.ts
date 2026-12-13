// tdzlet-1213 (round-trip residual, docs/e2e/ROUNDTRIP-RESIDUAL-1213.md; the
// r3a-1213 / clospos-1213 reports): register copies were printed as
// `let r2 = Promise;` / `let r1 = this;` / `let r0, r1, r2, r3;`, and hermesc
// v84 guards every later read of a `let` with `ThrowIfEmpty`, so the
// recompile differed (fixtures 760 `viaGlobal`, 921 `run`, 922). No read can
// be in those bindings' TDZ (spec 05 §3, "register declarations at HBC 84"),
// so at HBC 84 they print as `var`; v90+ hermesc elides the check and keeps
// `let`. Fixture 940.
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

const FIXTURE = "940-register-copy-tdz";
const VERSIONS = [84, 94, 96, 98, 99];
const FNS = ["viaGlobal", "Pair", "pick"];
const bytes = (v: number): Uint8Array => new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", FIXTURE, `v${v}.hbc`)));
const code = (v: number): string =>
  decompile(bytes(v), { moduleName: FIXTURE, resolveV98Ambiguity: true }).code;

// The decompiled body of the named function, without its nested closures.
const body = (out: string, name: string): string => {
  const at = out.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `no function ${name} in:\n${out}`);
  const next = out.indexOf("\n      function ", at + 1);
  const text = out.slice(at, next < 0 ? undefined : next);
  const inner = text.indexOf("function _fn");
  return inner < 0 ? text : text.slice(0, inner);
};

test("tdzlet-1213: at HBC 84 register declarations print as `var`, never `let`", () => {
  const out = code(84);
  for (const fn of FNS) {
    const b = body(out, fn);
    assert.ok(!/\blet\b/.test(b), `v84 ${fn} still declares with let:\n${b}`);
    assert.ok(/\bvar r\d/.test(b), `v84 ${fn} has no var register declaration:\n${b}`);
  }
});

test("tdzlet-1213: v90+ (no TDZ checks in hermesc) keep `let`", () => {
  for (const v of [94, 99]) {
    const b = body(code(v), "viaGlobal");
    assert.ok(/\blet r\d+ = Promise\b/.test(b), `v${v} viaGlobal:\n${b}`);
  }
});

test("tdzlet-1213: fixture 940 functions recompile to identical normalised bytecode at v84", (t) => {
  const v = 84;
  const hc = findHermesc(v);
  if (hc === null) return t.skip(`hermesc v${v} not available`);
  const out = code(v);
  const c = compileWithHermesc(hc, out, "m.js");
  assert.ok(c.ok, c.ok ? "" : c.error);
  const want = normaliseModule(parseHbc(bytes(v)), { strong: true });
  const got = new Set(normaliseModule(parseHbc(c.bytes), { strong: true }));
  const bad: string[] = [];
  for (const n of FNS) {
    const m = new RegExp(`// fn#(\\d+) "${n}"`).exec(out);
    assert.ok(m !== null, `no header for ${n}`);
    if (!got.has(want[Number(m[1])]!)) bad.push(n);
  }
  assert.deepEqual(bad, []);
});

test("tdzlet-1213: fixture 940 is T2 PASS at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIXTURE], versions: VERSIONS });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.results.length >= 5, `only ${report.results.map((r) => r.fixture.name).join(",")} ran`);
});
