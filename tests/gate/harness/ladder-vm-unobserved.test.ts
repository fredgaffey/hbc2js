// tests/gate/harness/ladder-vm-unobserved.test.ts — findings row 15 (HIGH,
// fix-runtier-1221): `runTier` returned PASS on trees whose own trace detail
// said "traces diverge at record N". Root cause: the D14 vm-agrees override
// in `ladder.ts` downgraded *any* candidate-vs-source.js trace divergence to
// PASS-with-caveat once the Hermes VM's print output matched the candidate's,
// but the VM cross-check only observes the print channel (print lines plus
// `uncaught <Name>`). A divergence in a `ret` / `globals` / `call` / ... record
// is something the VM never saw, so its agreement is no evidence about it.
// These tests pin: a divergence the VM cannot observe stays DIVERGENT; the
// two real repros (fixture 1813 before its fix, fixture 1950 on a
// pre-fix merge tree) stay DIVERGENT; and the legitimate print-channel D14
// override (ladder-d14-override.test.ts) still passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { runOracleLadder, VERDICT } from "../../../src/harness/ladder.ts";
import type { CheckResult } from "../../../src/harness/ladder.ts";
import { compileWithHermesc } from "../../../src/harness/roundtrip.ts";
import { findHermesVm } from "../../../src/harness/hermes-vm.ts";
import { chooseReference } from "../../../src/harness/reference-policy.ts";
import { findHermesc } from "../../support/hermesc.ts";
import { requireOracles } from "../../support/tiers.ts";

const FX = join(import.meta.dirname, "../../fixtures/harness/vm-unobserved");

function ready(t: TestContext, version: 99): string | null {
  const hermesc = findHermesc(version);
  const vm = findHermesVm(version);
  if (hermesc === null || vm === null) {
    const msg = `hermesc v${version} + Hermes VM v${version} required`;
    if (requireOracles()) throw new Error(`${msg} (HBC2JS_REQUIRE_ORACLES=1)`);
    t.skip(msg);
    return null;
  }
  return hermesc.path;
}

async function ladder(name: string, source: string, candidate: string, hbc: Uint8Array, version: 99, oracles: readonly ("syntax" | "trace" | "fuzz")[] = ["syntax", "trace"]): Promise<CheckResult> {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-ladder-unobs-"));
  try {
    const candidatePath = join(dir, "candidate.js");
    const sourcePath = join(dir, "source.js");
    writeFileSync(candidatePath, candidate);
    writeFileSync(sourcePath, source);
    const fixture = { name };
    const reference = chooseReference(fixture, version);
    assert.equal(reference.engine, "hermes-vm");
    assert.deepEqual(reference.knownDivergences, [], "must not be a curated known-divergence name");
    return await runOracleLadder({ fixture, candidateJsPath: candidatePath, sourceJsPath: sourcePath, reference, hbcBytes: hbc, hbcVersion: version, matchedCompilerReference: true, oracles, embeddedFilename: "source.js" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function traceOracle(r: CheckResult) {
  const o = r.oracles.find((x) => x.oracle === "trace");
  assert.ok(o !== undefined, JSON.stringify(r.oracles));
  return o;
}

/** The invariant the whole gate rests on: a trace oracle that reports a
 *  divergence never yields PASS unless a caveat explicitly owns it. */
function assertDivergent(r: CheckResult, recordKind: RegExp): void {
  const tr = traceOracle(r);
  assert.equal(r.verdict, VERDICT.DIVERGENT, JSON.stringify({ oracles: r.oracles, caveats: r.caveats }));
  assert.equal(tr.verdict, VERDICT.DIVERGENT);
  assert.match(tr.detail ?? "", /diverge at record \d+/);
  assert.match(tr.detail ?? "", /outside what the Hermes VM cross-check observes/, "the detail must say why the VM's agreement did not excuse it");
  assert.ok(tr.divergence !== undefined, "the divergence itself must stay in the report");
  assert.match(`${tr.divergence.a}\n${tr.divergence.b}`, recordKind);
  assert.ok(!r.caveats.some((c) => /PASS-with-caveat/.test(c)), JSON.stringify(r.caveats));
}

// Synthetic: identical print output, different final global value. The VM
// (prints only) agrees with the candidate; the `globals` record differs.
const SYN_SOURCE = `var g = 2;\nprint("same");\n`;
const SYN_CANDIDATE = `var g = 1;\nprint("same");\n`;

test("synthetic: a globals-only divergence with identical prints is DIVERGENT, not vm-agrees PASS", async (t) => {
  const hermesc = ready(t, 99);
  if (hermesc === null) return;
  const c = compileWithHermesc({ version: 99, path: hermesc }, SYN_SOURCE, "source.js");
  assert.ok(c.ok);
  assertDivergent(await ladder("runtier-1221-synthetic-globals", SYN_SOURCE, SYN_CANDIDATE, c.bytes, 99), /^globals /m);
});

// Synthetic: identical prints, different completion value of the script.
const RET_SOURCE = `print("same");\n(function () { return 1; })();\n"a";\n`;
const RET_CANDIDATE = `print("same");\n(function () { return 1; })();\n"b";\n`;

test("synthetic: a ret-only divergence with identical prints is DIVERGENT", async (t) => {
  const hermesc = ready(t, 99);
  if (hermesc === null) return;
  const c = compileWithHermesc({ version: 99, path: hermesc }, RET_SOURCE, "source.js");
  assert.ok(c.ok);
  assertDivergent(await ladder("runtier-1221-synthetic-ret", RET_SOURCE, RET_CANDIDATE, c.bytes, 99), /^ret /m);
});

test("repro 1813 (pre-fix decompiled output): globals [fn] vs [class] is DIVERGENT", async (t) => {
  if (ready(t, 99) === null) return;
  const d = join(FX, "1813");
  const r = await ladder("runtier-1221-repro-1813", readFileSync(join(d, "source.js"), "utf8"), readFileSync(join(d, "candidate.js"), "utf8"), new Uint8Array(readFileSync(join(d, "v99.hbc"))), 99);
  assertDivergent(r, /globals \{ns: \{X: \[class ~\/0\]\}/);
});

test("repro 1950 (pre-fix merge-tree output): ret _fn18{} vs print{} is DIVERGENT", async (t) => {
  if (ready(t, 99) === null) return;
  const d = join(FX, "1950");
  const r = await ladder("runtier-1221-repro-1950", readFileSync(join(d, "source.js"), "utf8"), readFileSync(join(d, "candidate.js"), "utf8"), new Uint8Array(readFileSync(join(d, "v99.hbc"))), 99);
  assertDivergent(r, /ret _fn18\{\}/);
});

// Control: the print-channel D14 override still fires when the only
// difference is one the VM observed (sloppy `arguments` aliasing).
const ALIAS_SOURCE = `function f(a) {\n  arguments[0] = 99;\n  print(a);\n}\nf(1);\n`;
const ALIAS_CANDIDATE = `function f(a) {\n  var reified0 = a;\n  reified0 = 99;\n  print(a);\n}\nf(1);\n`;

test("control: a print-channel divergence the VM confirms is still PASS-with-caveat", async (t) => {
  const hermesc = ready(t, 99);
  if (hermesc === null) return;
  const c = compileWithHermesc({ version: 99, path: hermesc }, ALIAS_SOURCE, "source.js");
  assert.ok(c.ok);
  const r = await ladder("runtier-1221-control-alias", ALIAS_SOURCE, ALIAS_CANDIDATE, c.bytes, 99);
  assert.equal(r.verdict, VERDICT.PASS, JSON.stringify({ oracles: r.oracles, caveats: r.caveats }));
  assert.ok(r.caveats.some((c2) => /vm-agrees evidence/.test(c2)), JSON.stringify(r.caveats));
});

// Control: the print-channel override must not hide a *second*, non-print
// divergence later in the trace.
const MIX_SOURCE = `var g = 2;\nfunction f(a) {\n  arguments[0] = 99;\n  print(a);\n}\nf(1);\n`;
const MIX_CANDIDATE = `var g = 1;\nfunction f(a) {\n  var reified0 = a;\n  reified0 = 99;\n  print(a);\n}\nf(1);\n`;

test("a VM-confirmed print divergence followed by a globals divergence is DIVERGENT", async (t) => {
  const hermesc = ready(t, 99);
  if (hermesc === null) return;
  const c = compileWithHermesc({ version: 99, path: hermesc }, MIX_SOURCE, "source.js");
  assert.ok(c.ok);
  const r = await ladder("runtier-1221-mixed", MIX_SOURCE, MIX_CANDIDATE, c.bytes, 99);
  assert.equal(r.verdict, VERDICT.DIVERGENT, JSON.stringify({ oracles: r.oracles, caveats: r.caveats }));
  assert.ok(!r.caveats.some((c2) => /PASS-with-caveat/.test(c2)), JSON.stringify(r.caveats));
});

// Mutation-check additions (each kills a named mutant of the observable-set
// definition in ladder.ts; see the fix-runtier-1221 report).
async function pair(t: TestContext, name: string, source: string, candidate: string, oracles?: readonly ("syntax" | "trace" | "fuzz")[]): Promise<CheckResult | null> {
  const hermesc = ready(t, 99);
  if (hermesc === null) return null;
  const c = compileWithHermesc({ version: 99, path: hermesc }, source, "source.js");
  assert.ok(c.ok);
  return await ladder(name, source, candidate, c.bytes, 99, oracles);
}

test("a console.* channel divergence is not VM-observable (hidden from the VM): DIVERGENT", async (t) => {
  const src = `print("same");\nif (typeof HermesInternal === "undefined") console.log("a");\n`;
  const r = await pair(t, "runtier-1221-console", src, src.replace('"a"', '"b"'));
  if (r !== null) assertDivergent(r, /console\.log/);
});

test("a drain-phase error divergence is not VM-observable: DIVERGENT", async (t) => {
  const src = `print("same");\nif (typeof HermesInternal === "undefined") setTimeout(function () { throw new TypeError("t"); }, 0);\n`;
  const r = await pair(t, "runtier-1221-drain-err", src, src.replace("TypeError", "RangeError"));
  if (r !== null) assertDivergent(r, /err/);
});

test("a fuzz-phase print divergence (after globals) is not VM-observable: DIVERGENT", async (t) => {
  const src = `function f() { print("x"); return 1; }\nprint("same");\n`;
  const r = await pair(t, "runtier-1221-fuzz-print", src, src.replace('"x"', '"y"'), ["syntax", "trace", "fuzz"]);
  if (r === null) return;
  assert.equal(r.verdict, VERDICT.DIVERGENT, JSON.stringify({ oracles: r.oracles, caveats: r.caveats }));
  assert.ok(!r.caveats.some((c) => /PASS-with-caveat/.test(c)), JSON.stringify(r.caveats));
});

test("control: a main-phase uncaught error the VM confirms is still PASS-with-caveat", async (t) => {
  const src = `function f(a) {\n  arguments[0] = 99;\n  print("before");\n  if (a === 99) throw new RangeError("r");\n  throw new TypeError("t");\n}\nf(1);\n`;
  const cand = `function f(a) {\n  var reified0 = a;\n  reified0 = 99;\n  print("before");\n  if (a === 99) throw new RangeError("r");\n  throw new TypeError("t");\n}\nf(1);\n`;
  const r = await pair(t, "runtier-1221-control-main-err", src, cand);
  if (r === null) return;
  assert.equal(r.verdict, VERDICT.PASS, JSON.stringify({ oracles: r.oracles, caveats: r.caveats }));
  assert.ok(r.caveats.some((c) => /vm-agrees evidence/.test(c)), JSON.stringify(r.caveats));
});

test("control: a __trace-channel divergence the VM confirms (as print output) is still PASS-with-caveat", async (t) => {
  const src = `function f(a) {\n  arguments[0] = 99;\n  (typeof __trace === "function" ? __trace : print)(a);\n}\nf(1);\n`;
  const cand = `function f(a) {\n  var reified0 = a;\n  reified0 = 99;\n  (typeof __trace === "function" ? __trace : print)(a);\n}\nf(1);\n`;
  const r = await pair(t, "runtier-1221-control-trace-channel", src, cand);
  if (r === null) return;
  assert.equal(r.verdict, VERDICT.PASS, JSON.stringify({ oracles: r.oracles, caveats: r.caveats }));
  assert.ok(r.caveats.some((c) => /vm-agrees evidence/.test(c)), JSON.stringify(r.caveats));
});
