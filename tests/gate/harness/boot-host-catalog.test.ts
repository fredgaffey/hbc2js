// Landing plan boothost, BH1 (prototype slice): the boot-host fact catalog
// and the fold deriveNativeManifest now is. Pure: no Hermes VM.
//  1. The seam with a fake catalog: fold semantics (order, absences,
//     constants precedence, projection to NativeManifest) and the new error
//     modes (HostRuleError, facts that do not survive JSON).
//  2. The real catalog: every rule's mandatory examples, run in Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CATALOG } from "../../../src/harness/boot-host/catalog.ts";
import { foldManifest, HostRuleError, ruleFacts, type Catalog } from "../../../src/harness/boot-host/fold.ts";
import type { FactRule, RuleFact } from "../../../src/harness/boot-host/facts.ts";

const rule = (id: string, derive: (s: string) => Iterable<RuleFact>): FactRule => ({ id, why: "test", derive, examples: [] });
const FAKE: Catalog = {
  known: [
    { kind: "module", name: "Core", constants: { a: 1, b: 2 } },
    { kind: "absent", name: "IosOnly" },
    { kind: "constants", module: "Lib", constants: { k: "known", m: null } },
    { kind: "sync", module: "Lib", method: "get", value: [1] },
    { kind: "promise", module: "Lib", method: "url", value: null },
  ],
  rules: [
    rule("libs", (s) => [...s.matchAll(/use\((\w+)\)/g)].map((m): RuleFact => ({ kind: "module", name: m[1]! }))),
    rule("lib-manifest", (s) => s.includes("cfg") ? [{ kind: "constants", module: "Lib", constants: { m: "rule" } }] : []),
    rule("startup", (s) => s.includes("proxy") ? [{ kind: "global", name: "__xModuleProxy", at: "startup", value: { stub: "jsi" } }, { kind: "global", name: "_V", at: "startup", value: { json: "3.3.0" } }] : []),
    rule("install", (s) => s.includes("install()") ? [{ kind: "installer", module: "", method: "install", installs: [{ name: "getX", value: { stub: "fn" } }, { name: "setX", value: { stub: "fn" } }], returns: "true" }] : []),
  ],
};

test("boot-host fold: known modules, then rule modules (not absent, first wins), sorted; known constants under a present module only", () => {
  const m = foldManifest("use(Zed) use(Lib) use(IosOnly) use(Gone)", { absent: ["Gone"] }, FAKE);
  assert.deepEqual(m, { schema: "boot-native/1", present: { Core: { a: 1, b: 2 }, Lib: { k: "known", m: null }, Zed: {} } });
  assert.deepEqual(foldManifest("", {}, FAKE).present, { Core: { a: 1, b: 2 } });
});

test("boot-host fold: an override's present module replaces the known module's constants (over catalog constants) and may un-absent", () => {
  const m = foldManifest("", { present: { Core: { b: 3 }, Lib: true, IosOnly: true }, absent: ["Nope"] }, FAKE);
  assert.deepEqual(m.present, { Core: { b: 3 }, IosOnly: {}, Lib: { k: "known", m: null } });
  assert.deepEqual(foldManifest("", { absent: ["Core"] }, FAKE).present, {});
});

test("boot-host fold: rule constants apply after the override, but keys the override sets win", () => {
  assert.deepEqual(foldManifest("use(Lib) cfg", {}, FAKE).present.Lib, { k: "known", m: "rule" });
  assert.deepEqual(foldManifest("use(Lib) cfg", { present: { Lib: { m: "app" } } }, FAKE).present.Lib, { k: "known", m: "app" });
  assert.equal(foldManifest("cfg", {}, FAKE).present.Lib, undefined, "constants never make a module present");
});

test("boot-host fold: startup globals and installer facts project onto jsiGlobals / jsiValues / installGlobals", () => {
  const m = foldManifest("proxy install()", {}, FAKE);
  assert.deepEqual(m.jsiGlobals, ["__xModuleProxy"]);
  assert.deepEqual(m.jsiValues, { _V: "3.3.0" });
  assert.deepEqual(m.installGlobals, ["getX", "setX"]);
  assert.deepEqual(Object.keys(m), ["schema", "present", "jsiGlobals", "installGlobals", "jsiValues"]);
});

test("boot-host fold: a throwing rule raises HostRuleError naming the rule, never 'no evidence'", () => {
  const bad: Catalog = { ...FAKE, rules: [...FAKE.rules, rule("broken", () => { throw new RangeError("boom"); })] };
  assert.throws(() => foldManifest("x", {}, bad), (e: unknown) => e instanceof HostRuleError && e.id === "broken" && e.cause instanceof RangeError);
});

test("boot-host fold: a fact that does not survive JSON (function, undefined in a value) is rejected", () => {
  const fn: Catalog = { ...FAKE, rules: [rule("fn", () => [{ kind: "constants", module: "M", constants: { f: () => 1 } }])] };
  assert.throws(() => ruleFacts(fn.rules, ""), (e: unknown) => e instanceof HostRuleError && e.id === "fn" && /JSON/.test(String((e.cause as Error).message)));
  const undef: Catalog = { ...FAKE, rules: [rule("undef", () => [{ kind: "global", name: "g", at: "startup", value: { json: { a: undefined } } }])] };
  assert.throws(() => ruleFacts(undef.rules, ""), HostRuleError);
});

test("boot-host fold: a rule fact the fold does not consume is rejected, not silently dropped", () => {
  const bad = (id: string, f: unknown): Catalog => ({ ...FAKE, rules: [rule(id, () => [f as RuleFact])] });
  for (const [id, f] of [
    ["absent", { kind: "absent", name: "X" }],
    ["sync", { kind: "sync", module: "M", method: "f", value: 1 }],
    ["promise", { kind: "promise", module: "M", method: "f", value: 1 }],
    ["global-fn", { kind: "global", name: "g", at: "startup", value: { stub: "fn" } }],
    ["global-json-object", { kind: "global", name: "g", at: "startup", value: { json: { a: 1 } } }],
  ] as const) {
    assert.throws(() => foldManifest("x", {}, bad(id, f)), (e: unknown) => e instanceof HostRuleError && e.id === id && /not consumed/.test(String((e.cause as Error).message)), id);
  }
});

test("boot-host catalog: rule ids are unique and every rule has at least one example", () => {
  const ids = CATALOG.rules.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const r of CATALOG.rules) assert.ok(r.examples.length > 0, `rule ${r.id} has no example`);
  for (const f of CATALOG.known) assert.deepEqual(JSON.parse(JSON.stringify(f)), f, `known fact ${JSON.stringify(f)} does not survive JSON`);
});

for (const r of CATALOG.rules) r.examples.forEach((ex, i) => {
  test(`boot-host catalog example: ${r.id} #${i}`, () => {
    assert.deepEqual(ruleFacts([r], ex.bundle), ex.expect === "none" ? [] : ex.expect, `rule ${r.id} example ${i}`);
  });
});
