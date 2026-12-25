// docs/DECISIONS.md D17a point (1) "guess": evidence-scored candidates for
// modules the match stage left unattributed. Pure unit tests against
// synthetic ModuleInventory/MatchReport shapes — no large bundle or network
// access needed to exercise the scoring logic itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guessModules, isHintEligibleEvidence } from "../../../src/deps/guess.ts";
import type { ModuleInventory, InventoryModule } from "../../../src/deps/inventory.ts";
import type { MatchReport, ModuleAttribution } from "../../../src/deps/match.ts";

function invModule(overrides: Partial<InventoryModule>): InventoryModule {
  return {
    factoryFunctionIndex: 0,
    localModuleId: 0,
    depCount: 0,
    depIds: [],
    nestedFunctionIndices: [],
    functionIndices: [0],
    instrCount: 20,
    stringConstants: [],
    exactHash: null,
    fuzzyHash: null,
    stringSetHash: "x",
    factoryStringSetHash: null,
    factoryStringCount: 0,
    factoryOnly: true,
    fuzzyHashSet: "fuzzyset-x",
    nestedExactHashSet: null,
    nestedFuzzyHashSet: null,
    nestedStringConstants: [],
    ...overrides,
  };
}

function attribution(overrides: Partial<ModuleAttribution>): ModuleAttribution {
  return { localModuleId: 0, factoryFunctionIndex: 0, depCount: 0, nestedFunctionCount: 0, instrCount: 20, stringConstants: [], owners: [], ownerBasis: null, ambiguousOwnerHash: false, ...overrides };
}

function makeInventoryAndReport(modules: InventoryModule[], attributions: ModuleAttribution[]): { inventory: ModuleInventory; matchReport: MatchReport } {
  const inventory: ModuleInventory = { hbcVersion: 94, totalFunctions: modules.length, moduledFunctionCount: modules.length, modules, functions: [] };
  const unattributed = attributions.filter((a) => a.owners.length === 0);
  const matchReport: MatchReport = { hbcVersion: 94, totalFunctions: modules.length, totalModules: modules.length, packagesChecked: 0, packages: [], moduleAttributions: attributions, unattributedModules: unattributed };
  return { inventory, matchReport };
}

test("native-module string constant is a strong, direct guess", async () => {
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["RNCAsyncStorage", "getItem", "setItem"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 1);
  const best = guesses[0]!.candidates[0]!;
  assert.equal(best.package, "@react-native-async-storage/async-storage");
  assert.ok(best.evidence.some((e) => e.kind === "native-module"));
});

test("a hostile string constant named after an Object.prototype member is never mistaken for a native-module hit", async () => {
  // Guards against the plain-object-literal prototype-pollution footgun this
  // map used to have: NATIVE_MODULE_TO_PACKAGE["hasOwnProperty"] must be
  // undefined, not Object.prototype.hasOwnProperty.
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["hasOwnProperty", "toString", "constructor"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 0, "no real evidence here — must not guess anything, and definitely not a function object");
});

test("URL/API host constant maps to its SDK package", async () => {
  const mod = invModule({ factoryFunctionIndex: 2, localModuleId: 2, stringConstants: ["https://api.stripe.com/v1/tokens", "unrelated string"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 2, localModuleId: 2 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 1);
  assert.equal(guesses[0]!.candidates[0]!.package, "@stripe/stripe-react-native");
});

test("dependency-edge propagation requires a non-trivial identified fraction, not a single lucky hit", async () => {
  // Module 5 depends on [10, 11, 12, 13, 14, 15, 16] (7 deps); only module 10
  // is identified (owned by "leftpad@1.0.0"). 1/7 identified must NOT be
  // enough to call this "leftpad" — the single-coincidence risk match.ts's
  // own module-count tiering guards against (docs/PACKAGE-SIGNATURES.md §5.4).
  const owned = attribution({ localModuleId: 10, factoryFunctionIndex: 10, owners: ["leftpad@1.0.0"] });
  const unmatched = invModule({ factoryFunctionIndex: 5, localModuleId: 5, depCount: 7, depIds: [10, 11, 12, 13, 14, 15, 16] });
  const { inventory, matchReport } = makeInventoryAndReport([invModule({ factoryFunctionIndex: 10, localModuleId: 10 }), unmatched], [owned, attribution({ factoryFunctionIndex: 5, localModuleId: 5 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 0, "1/7 identified deps is too weak a signal to guess a package");
});

test("dependency-edge propagation fires when most/all identified deps agree on one package", async () => {
  const owned1 = attribution({ localModuleId: 10, factoryFunctionIndex: 10, owners: ["some-pkg@2.0.0"] });
  const owned2 = attribution({ localModuleId: 11, factoryFunctionIndex: 11, owners: ["some-pkg@2.0.0"] });
  const unmatched = invModule({ factoryFunctionIndex: 5, localModuleId: 5, depCount: 2, depIds: [10, 11] });
  const { inventory, matchReport } = makeInventoryAndReport(
    [invModule({ factoryFunctionIndex: 10, localModuleId: 10 }), invModule({ factoryFunctionIndex: 11, localModuleId: 11 }), unmatched],
    [owned1, owned2, attribution({ factoryFunctionIndex: 5, localModuleId: 5 })],
  );

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 1);
  assert.equal(guesses[0]!.candidates[0]!.package, "some-pkg");
  assert.equal(
    guesses[0]!.candidates[0]!.evidence.find((e) => e.kind === "dependency-edge")?.detail,
    "2/2 deps owned by some-pkg@2.0.0",
  );
});

test("react-foundation/react-native-foundation baseline owners never seed a dependency-edge guess", async () => {
  const owned = attribution({ localModuleId: 10, factoryFunctionIndex: 10, owners: ["react-foundation@18.2.0"] });
  const unmatched = invModule({ factoryFunctionIndex: 5, localModuleId: 5, depCount: 1, depIds: [10] });
  const { inventory, matchReport } = makeInventoryAndReport([invModule({ factoryFunctionIndex: 10, localModuleId: 10 }), unmatched], [owned, attribution({ factoryFunctionIndex: 5, localModuleId: 5 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 0, "a baseline-only dependency is not real signal about which package an unmatched module belongs to");
});

test("the npm search is opt-in: an unset offline option never searches, an explicit false does", async () => {
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["some-totally-unknown-package-name"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);

  let calls = 0;
  const search = async () => (calls++, []);
  await guessModules(inventory, matchReport, { search });
  assert.equal(calls, 0);
  await guessModules(inventory, matchReport, { offline: false, search });
  assert.equal(calls, 1);
});

test("offline mode never calls the injected search function", async () => {
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["some-totally-unknown-package-name"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);

  let called = false;
  await guessModules(inventory, matchReport, { offline: true, search: async () => ((called = true), []) });
  assert.equal(called, false);
});

test("a bare curated package-name string constant carries no version", async () => {
  const mod = invModule({ factoryFunctionIndex: 3, localModuleId: 3, stringConstants: ["react-native-gesture-handler"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 3, localModuleId: 3 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 1);
  const best = guesses[0]!.candidates[0]!;
  assert.equal(best.package, "react-native-gesture-handler");
  assert.equal(best.version, null);
  assert.ok(best.evidence.some((e) => e.kind === "package-name-string"));
});

test("a curated package-name string constant with an embedded version carries that version (D17a hint-tier clue)", async () => {
  const mod = invModule({ factoryFunctionIndex: 4, localModuleId: 4, stringConstants: ["react-native-gesture-handler@2.14.0"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 4, localModuleId: 4 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 1);
  const best = guesses[0]!.candidates[0]!;
  assert.equal(best.package, "react-native-gesture-handler");
  assert.equal(best.version, "2.14.0");
  assert.ok(best.evidence.some((e) => e.kind === "package-name-string"));
});

test("a scoped curated package-name string constant with a version is recognised too", async () => {
  const mod = invModule({ factoryFunctionIndex: 5, localModuleId: 5, stringConstants: ["@stripe/stripe-react-native@0.35.1"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 5, localModuleId: 5 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 1);
  const best = guesses[0]!.candidates[0]!;
  assert.equal(best.package, "@stripe/stripe-react-native");
  assert.equal(best.version, "0.35.1");
});

test("an uncurated name@version-shaped string is not treated as evidence at all", async () => {
  const mod = invModule({ factoryFunctionIndex: 6, localModuleId: 6, stringConstants: ["totally-unheard-of-package@1.0.0"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 6, localModuleId: 6 })]);

  const guesses = await guessModules(inventory, matchReport, { offline: true });
  assert.equal(guesses.length, 0);
});

test("isHintEligibleEvidence: native-module and url-host qualify alone; package-name-string only with a version; nothing else does", () => {
  assert.equal(isHintEligibleEvidence("native-module", null), true);
  assert.equal(isHintEligibleEvidence("url-host", null), true);
  assert.equal(isHintEligibleEvidence("package-name-string", "1.2.3"), true);
  assert.equal(isHintEligibleEvidence("package-name-string", null), false);
  assert.equal(isHintEligibleEvidence("dependency-edge", null), false);
  assert.equal(isHintEligibleEvidence("apk", null), false);
  assert.equal(isHintEligibleEvidence("npm-search", "1.2.3"), false);
});

test("online mode falls back to the injected npm search when no direct clue exists", async () => {
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["some-totally-unknown-package-name"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);

  const guesses = await guessModules(inventory, matchReport, {
    offline: false,
    search: async (query) => {
      assert.equal(query, "some-totally-unknown-package-name");
      return [{ name: "found-package", version: "1.2.3", description: undefined }];
    },
  });
  assert.equal(guesses.length, 1);
  assert.equal(guesses[0]!.candidates[0]!.package, "found-package");
  assert.equal(guesses[0]!.candidates[0]!.version, "1.2.3");
});

test("npm-search queries are deduped: two modules with the same lead string call search once", async () => {
  const modA = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["some-shared-lead"] });
  const modB = invModule({ factoryFunctionIndex: 2, localModuleId: 2, stringConstants: ["some-shared-lead"] });
  const { inventory, matchReport } = makeInventoryAndReport(
    [modA, modB],
    [attribution({ factoryFunctionIndex: 1, localModuleId: 1 }), attribution({ factoryFunctionIndex: 2, localModuleId: 2 })],
  );

  let calls = 0;
  const guesses = await guessModules(inventory, matchReport, {
    offline: false,
    search: async (query) => {
      calls++;
      assert.equal(query, "some-shared-lead");
      return [{ name: "found-package", version: "1.2.3", description: undefined }];
    },
  });

  assert.equal(calls, 1);
  assert.equal(guesses.length, 2);
  assert.equal(guesses[0]!.candidates[0]!.package, "found-package");
  assert.equal(guesses[1]!.candidates[0]!.package, "found-package");
});

// corpus-guess-generic: a bare package-name string is the weakest evidence
// there is; a single-token name (no '-', '.', '/', '@') that merely equals a
// known package must not become a guess ("focus", "event", "round", ...).
test("corpus-guess-generic: single-word known-package string is not a guess", async () => {
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["focus", "event", "fallback", "round"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);
  const knownPackages = new Set(["focus", "event", "fallback", "round"]);
  const guesses = await guessModules(inventory, matchReport, { offline: true, knownPackages });
  assert.equal(guesses.length, 0);
});

test("corpus-guess-generic: separator-shaped known-package string and name@version still guess", async () => {
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["react-native-fancy", "focus@1.2.3"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);
  const knownPackages = new Set(["react-native-fancy", "focus"]);
  const guesses = await guessModules(inventory, matchReport, { offline: true, knownPackages });
  const names = guesses[0]!.candidates.map((c) => c.package).sort();
  assert.deepEqual(names, ["focus", "react-native-fancy"]);
});

test("corpus-guess-generic: npm-search lead requires a package-shaped (separator) string", async () => {
  const mod = invModule({ factoryFunctionIndex: 1, localModuleId: 1, stringConstants: ["regex", "sections"] });
  const { inventory, matchReport } = makeInventoryAndReport([mod], [attribution({ factoryFunctionIndex: 1, localModuleId: 1 })]);
  const queries: string[] = [];
  const search = async (q: string) => { queries.push(q); return [{ name: q, version: "1.0.0", description: "" }]; };
  const guesses = await guessModules(inventory, matchReport, { offline: false, search });
  assert.equal(guesses.length, 0);
  assert.deepEqual(queries, []);
});
