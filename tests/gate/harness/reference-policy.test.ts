// docs/specs/06-harness.md §4, §11 item 3, §12 acceptance — reference policy
// unit tests: all three rules, plus HA-06's throw-vs-caveat distinction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseReference, KNOWN_DIVERGENT_FIXTURES, KNOWN_VERSIONS } from "../../../src/harness/reference-policy.ts";
import { findHermesVm } from "../../../src/harness/hermes-vm.ts";

const NON_DIVERGENT_FIXTURE = { name: "01-if-else-chain" };
const DIVERGENT_FIXTURE = { name: "18-closure-loop-let" };

test("rule 1: a matching Hermes VM present -> hermes-vm, for every version this repo can build/fetch one", () => {
  for (const v of [84, 94, 99]) {
    if (findHermesVm(v) === null) continue; // environment-dependent; see docs/TOOLCHAIN.md
    const choice = chooseReference(NON_DIVERGENT_FIXTURE, v);
    assert.equal(choice.engine, "hermes-vm");
    assert.ok(choice.vm !== undefined);
    assert.equal(choice.vm?.hbcVersion, v);
  }
});

test("rule 1 applies regardless of known-divergence status (no VM caveat needed), but still records the construct informationally", () => {
  for (const v of [84, 94, 99]) {
    if (findHermesVm(v) === null) continue;
    const choice = chooseReference(DIVERGENT_FIXTURE, v);
    assert.equal(choice.engine, "hermes-vm");
    assert.deepEqual(choice.knownDivergences, [DIVERGENT_FIXTURE.name]);
  }
});

test("rule 2: no VM, not a known-divergence construct -> expected-txt, no caveat", () => {
  const choice = chooseReference({ name: "99-does-not-exist-and-is-not-divergent" }, 89);
  assert.equal(choice.engine, "expected-txt");
  assert.deepEqual(choice.knownDivergences, []);
});

test("rule 3: no VM, known-divergence construct -> expected-txt WITH a caveat, even at an unmeasured version (v96/v98)", () => {
  for (const name of Object.keys(KNOWN_DIVERGENT_FIXTURES)) {
    for (const v of [96, 98]) {
      if (findHermesVm(v) !== null) continue; // would take rule 1 instead
      const choice = chooseReference({ name }, v);
      assert.equal(choice.engine, "expected-txt");
      assert.deepEqual(choice.knownDivergences, [name], `${name} v${v} must carry a caveat`);
      assert.match(choice.reason, /unmeasured|no Hermes VM|InternalBytecode/);
    }
  }
});

test("the four construct-tier known divergences are populated for 84/89/94/96/98/99 (fixtures-expected-vm: 96/98 now measured; spec 06 §4's table, from the AGENT-LOG measurement)", () => {
  const expected = ["18-closure-loop-let", "20-let-const-tdz", "42-rest-params", "49-arguments-object"];
  for (const name of expected) {
    const row = KNOWN_DIVERGENT_FIXTURES[name]!;
    for (const v of [84, 89, 94, 96, 98, 99]) {
      assert.equal(row[v], "diverges", `${name} v${v} should be measured "diverges"`);
    }
  }
});

test("the two adversarial-tier (D22a) known divergences are populated for 94/96/99, NOT assumed at 84/89/98 (2026-08-31 triage)", () => {
  const expected = ["06-closure-loop-var-vs-let", "30-tdz-shadowing"];
  for (const name of expected) {
    const row = KNOWN_DIVERGENT_FIXTURES[name]!;
    for (const v of [94, 96, 99]) {
      assert.equal(row[v], "diverges", `${name} v${v} should be measured "diverges"`);
    }
    assert.equal(row[84], undefined, `${name} v84 should be explicitly unmeasured, not assumed (no adversarial .hbc exists at v84)`);
    assert.equal(row[89], undefined, `${name} v89 should be explicitly unmeasured, not assumed`);
    assert.equal(row[98], undefined, `${name} v98 should be explicitly unmeasured, not assumed`);
  }
});

test("KNOWN_DIVERGENT_FIXTURES contains exactly the construct-tier four, the adversarial-tier two and the per-version lowering/VM ones (840, 1041, 1130, 1290, 1293, 1302, 1310, 1500, 1870, 1900) — no untracked entries", () => {
  const expected = ["18-closure-loop-let", "20-let-const-tdz", "42-rest-params", "49-arguments-object", "06-closure-loop-var-vs-let", "30-tdz-shadowing", "840-destructure-default-throw-open", "1041-literal-proto-own-key", "1130-fn-length-default-before-rest", "1290-copy-data-properties-defines-not-sets", "1293-array-destructure-fast-path", "1302-global-var-redeclare-host", "1310-method-not-constructible", "1500-class-unraised-keeps-class-semantics", "1870-arrow-not-constructible", "1900-tagged-template-shared-site-id"];
  assert.deepEqual(Object.keys(KNOWN_DIVERGENT_FIXTURES).sort(), expected.sort());
});

test("HA-06: throws on an unmeasured, NON-divergent (fixture, version) pair rather than silently guessing", () => {
  assert.throws(() => chooseReference(NON_DIVERGENT_FIXTURE, 12345), /not in KNOWN_VERSIONS/);
});

test("HA-06 counterpart: an unmeasured version does NOT throw for a known-divergence construct — it caveats instead", () => {
  // 12345 has no VM (findHermesVm returns null for any version this repo has
  // never heard of), and is not in KNOWN_VERSIONS, but the fixture IS a named
  // known-divergence construct, so the policy still has a defensible answer.
  const choice = chooseReference(DIVERGENT_FIXTURE, 12345);
  assert.equal(choice.engine, "expected-txt");
  assert.deepEqual(choice.knownDivergences, [DIVERGENT_FIXTURE.name]);
});

test("KNOWN_VERSIONS carries the versions D14 has an opinion about", () => {
  assert.deepEqual([...KNOWN_VERSIONS].sort((a, b) => a - b), [84, 89, 94, 96, 98, 99]);
});

// fixtures-expected-vm: the four known divergences, run for real. Wherever a
// VM exists, the ORIGINAL .hbc under that VM must (a) still differ from the
// Node-captured expected.txt (so the table is not stale) and (b) be picked as
// the reference (knownDivergences is informational only). Skips versions without a VM.
test("known-divergent construct fixtures: original .hbc under each VM differs from expected.txt, and chooseReference picks the VM", async () => {
  const fs = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const root = new URL("../../fixtures/constructs/", import.meta.url).pathname;
  for (const name of Object.keys(KNOWN_DIVERGENT_FIXTURES).filter((n) => fs.existsSync(`${root}${n}/expected.txt`))) {
    for (const v of [94, 96, 98, 99]) {
      const vm = findHermesVm(v);
      const hbc = `${root}${name}/v${v}.hbc`;
      if (vm === null || !fs.existsSync(hbc)) continue;
      const run = spawnSync(vm.path, [hbc], { encoding: "utf8" });
      const expectedTxt = fs.readFileSync(`${root}${name}/expected.txt`, "utf8");
      // A row lists the versions it measured; an unlisted version with a VM
      // must MATCH Node (840: only the 84-96 lowering diverges, spec 16 8.10).
      if (KNOWN_DIVERGENT_FIXTURES[name]![v] !== "diverges") {
        assert.equal(run.stdout, expectedTxt, `${name} v${v}: not listed as divergent, so the VM must match Node`);
        continue;
      }
      assert.notEqual(run.stdout, expectedTxt, `${name} v${v}: VM now matches Node; table is stale`);
      const choice = chooseReference({ name }, v);
      assert.equal(choice.engine, "hermes-vm", `${name} v${v}`);
      assert.deepEqual(choice.knownDivergences, [name], `${name} v${v}`);
    }
  }
});

test("840-destructure-default-throw-open diverges only where hermesc lowers defaults without the abrupt-close try (84/94/96), never at 98/99", () => {
  const row = KNOWN_DIVERGENT_FIXTURES["840-destructure-default-throw-open"]!;
  for (const v of [84, 94, 96]) assert.equal(row[v], "diverges", `v${v}`);
  for (const v of [89, 98, 99]) assert.equal(row[v], undefined, `v${v} must not be listed`);
});

// land15-1214: fixture 1230 declares a global `var __proto__`. Its decompile
// (an own data property via defineProperty) is right under Node's plain global
// and the Hermes VMs (tests/gate/decompile/huntj-1214-literals.test.ts), but the
// harness runs programs in a `vm` context, whose contextified global sends
// `globalThis.__proto__ = v` to the inherited setter even after the own
// property exists. That is the harness sandbox, not the decompile: the
// fixture's trace comparison carries a named caveat at every version.
test("node-sandbox artifact: 1230-global-var-named-proto is excused at every version, with the sandbox named in the reason", () => {
  const fixture = { name: "1230-global-var-named-proto" };
  for (const v of [84, 94, 96, 98, 99]) {
    const choice = chooseReference(fixture, v);
    assert.deepEqual(choice.knownDivergences, [fixture.name], `v${v}`);
    assert.match(choice.reason, /vm-context sandbox/, `v${v}`);
  }
  assert.ok(!Object.hasOwn(KNOWN_DIVERGENT_FIXTURES, fixture.name), "not a Hermes-vs-Node divergence: Hermes and Node agree");
});

// q5-harness-1221: fixture 1302 redeclares a configurable host global with
// `var`. ES (CreateGlobalVarBinding) leaves an existing own property alone, so
// V8 keeps setTimeout configurable; the Hermes VM's DeclareGlobalVar makes it
// non-configurable (measured: v94/v96/v98/v99 all print "function false true
// true"). A genuine Node-vs-Hermes divergence, so the identity decompiler
// (source.js run under Node) cannot match the VM; D14 keeps the VM as reference.
test("known divergence: 1302-global-var-redeclare-host diverges at every VM version", () => {
  const row = KNOWN_DIVERGENT_FIXTURES["1302-global-var-redeclare-host"];
  assert.ok(row !== undefined);
  for (const v of [94, 96, 98, 99]) assert.equal(row[v], "diverges", `v${v}`);
  assert.deepEqual(chooseReference({ name: "1302-global-var-redeclare-host" }, 94).knownDivergences, ["1302-global-var-redeclare-host"]);
});
