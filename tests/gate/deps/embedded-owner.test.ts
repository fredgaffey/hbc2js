// Embedded-package reattribution (docs/DEPS.md "Embedded packages"):
// a whole-bundle signature (react-native@0.72.17 is a Metro bundle of
// `require("react-native")` with no module paths) holds a copy of every
// package RN pulls in, so hash ownership names RN for react's own modules
// (rn-template-0.72: 152/153 = react index + production build, 192/193 =
// react/jsx-runtime). The fixture below is that shape with neutral names:
// `host` embeds `lib` (most of lib's hashes are also in host's signature).
//   10 lib shim      (factory hash shared by lib and host, -> 11)
//   11 lib impl      (factory only in host, 4 nested functions lib also holds)
//   12 lib shim      (shared shim hash, -> 13)
//   13 lib internal  (host-only hashes, requires only 10, imported only by 12)
//   14 host shim     (same shared shim hash, -> 15)
//   15 host impl     (host-only hashes)
//   16 host helper   (host-only, no deps, imported by the app)
//   17 host module   (2 lib-held nested functions: below the evidence floor)
//   18 host module   (requires only 10, but imported by the app, not a lib shim)
//   19 host internal (requires only 10, imported only by 20)
//   20 host shim     (shared shim hash, -> 19, imported only by host module 21)
//   21 host module   (host-only; requires 20)
//    0 app           (unclaimed; requires 10, 12, 14, 16, 18, 21)
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchInventory } from "../../../src/deps/match.ts";
import type { ModuleInventory } from "../../../src/deps/inventory.ts";
import type { LoadedSig } from "../../../src/deps/db.ts";
import type { SigDbFile } from "../../../src/deps/sigdb-types.ts";

const I = 40; // every function is sizeable (>= the default minInstr of 8)

function sig(pkg: string, hashes: readonly string[]): LoadedSig {
  const file: SigDbFile = {
    schema: 2,
    package: pkg,
    version: "1.0.0",
    hbcVersion: 96,
    hashScheme: 2,
    totalFunctions: hashes.length,
    rawFunctionCount: hashes.length,
    subtractedBaselines: [],
    functions: hashes.map((h, index) => ({ index, name: `f${index}`, paramCount: 1, instrCount: I, exactHash: h, fuzzyHash: `fz-${pkg}-${index}`, stringSetHash: `ss-${pkg}-${index}`, stringCount: 0 })),
    modules: [{ factoryFunctionIndex: 0, localModuleId: 0, depCount: 0, depIds: [], factoryExactHash: hashes[0]!, factoryFuzzyHash: `fz-${pkg}-0`, nestedFunctionCount: 0, functionSetHash: `fs-${pkg}`, factoryIsBaseline: false }],
    toolchainBaseline: false,
    provenance: { packageSha256: null, metroVersion: null, reactNativeVersion: null, hermescVersion: 96, hermescRnEra: null, repoCommit: null, builtAt: "2026-01-01T00:00:00.000Z" },
  } as SigDbFile;
  return { file, layer: "shared", path: `/fixture/${pkg}.json` };
}

const LIB = ["SHIM", "LIB_IMPL", "L1", "L2", "L3", "L4"];
const HOST = ["SHIM", "HOST_IMPL", "L1", "L2", "L3", "L4", "J", "J_IN", "H_IMPL", "H1", "H2", "H3", "H4", "B", "B_IN", "M17", "M18", "M19", "M21"];

/** [localModuleId, function hashes (factory first), depIds]. */
type Spec = readonly [number, readonly string[], readonly number[]];
const SPECS: readonly Spec[] = [
  [0, ["APP"], [10, 12, 14, 16, 18, 21]],
  [10, ["SHIM"], [11]],
  [11, ["HOST_IMPL", "L1", "L2", "L3", "L4"], []],
  [12, ["SHIM"], [13]],
  [13, ["J", "J_IN"], [10]],
  [14, ["SHIM"], [15]],
  [15, ["H_IMPL", "H1", "H2", "H3", "H4"], []],
  [16, ["B", "B_IN"], []],
  [17, ["M17", "L1", "L2", "H1", "H2", "H3", "H4"], []],
  [18, ["M18"], [10]],
  [19, ["M19"], [10]],
  [20, ["SHIM"], [19]],
  [21, ["M21"], [20]],
];

function inventory(specs: readonly Spec[] = SPECS): ModuleInventory {
  const functions: ModuleInventory["functions"][number][] = [];
  const modules: ModuleInventory["modules"][number][] = [];
  for (const [id, hashes, depIds] of specs) {
    const idx = hashes.map((h) => {
      functions.push({ index: functions.length, name: h, paramCount: 1, instrCount: I, exactHash: h, fuzzyHash: `tfz-${functions.length}`, stringSetHash: `tss-${functions.length}`, stringCount: 0 });
      return functions.length - 1;
    });
    modules.push({
      factoryFunctionIndex: idx[0]!,
      localModuleId: id,
      depCount: depIds.length,
      depIds,
      nestedFunctionIndices: idx.slice(1),
      functionIndices: idx,
      instrCount: I * idx.length,
      stringConstants: [],
      exactHash: hashes[0]!,
      fuzzyHash: `tfz-${idx[0]}`,
      stringSetHash: `tss-${idx[0]}`,
      factoryStringSetHash: `tfss-${idx[0]}`,
      factoryStringCount: 0,
      factoryOnly: idx.length === 1,
      fuzzyHashSet: `tfzs-${id}`,
      nestedExactHashSet: null,
      nestedFuzzyHashSet: null,
      nestedStringConstants: [],
    } as ModuleInventory["modules"][number]);
  }
  return { hbcVersion: 96, totalFunctions: functions.length, moduledFunctionCount: functions.length, modules, functions };
}

function ownerOf(inv: ModuleInventory, dbs: readonly LoadedSig[]): Map<number, string | null> {
  const r = matchInventory(inv, dbs);
  return new Map(r.moduleAttributions.map((m) => [m.localModuleId!, m.owners[0] === undefined ? null : m.owners[0].slice(0, m.owners[0].lastIndexOf("@"))]));
}

test("embedded-owner: a package embedded in a whole-bundle signature gets its own impl, shims and internal modules back", () => {
  const own = ownerOf(inventory(), [sig("host", HOST), sig("lib", LIB)]);
  assert.equal(own.get(11), "lib", "11: 4 of 5 sizeable functions are lib's (function evidence)");
  assert.equal(own.get(10), "lib", "10: a shim lib claims, re-exporting a lib module");
  assert.equal(own.get(13), "lib", "13: requires only lib, imported only through a lib-claimed shim");
  assert.equal(own.get(12), "lib", "12: shim re-exporting 13");
});

test("embedded-owner: the host keeps its own modules (same shim hash, helpers, weak or app-facing evidence)", () => {
  const own = ownerOf(inventory(), [sig("host", HOST), sig("lib", LIB)]);
  assert.equal(own.get(14), "host", "14: same shim hash, but it re-exports a host module");
  assert.equal(own.get(15), "host");
  assert.equal(own.get(16), "host", "16: no lib evidence at all (the babel-helper case: no signature, so no reattribution)");
  assert.equal(own.get(17), "host", "17: only 2 lib-held functions, below the evidence floor");
  assert.equal(own.get(18), "host", "18: requires only lib, but the app imports it directly");
  assert.equal(own.get(19), "host", "19: reached only through a lib-hash shim that only host code imports (a host dependency)");
  assert.equal(own.get(20), "host");
  assert.equal(own.get(0), null);
});

test("embedded-owner: without the embedding (lib's hashes mostly absent from host) nothing moves", () => {
  // host no longer holds lib's nested functions: lib is not embedded in it.
  const hostOnly = HOST.filter((h) => !/^L\d$/.test(h));
  const inv = inventory(SPECS.map(([id, hs, d]) => (id === 11 ? [id, ["HOST_IMPL", "X1", "X2", "X3", "X4"], d] : [id, hs, d]) as Spec));
  const own = ownerOf(inv, [sig("host", [...hostOnly, "X1", "X2", "X3", "X4"]), sig("lib", LIB)]);
  assert.equal(own.get(11), "host");
  assert.equal(own.get(10), "host");
  assert.equal(own.get(13), "host");
});

test("embedded-owner: the embedded package must be the smaller one (the host never moves into a package it contains)", () => {
  // Two packages with identical hash sets: neither strictly embeds the other.
  const own = ownerOf(inventory(), [sig("host", HOST), sig("twin", HOST)]);
  assert.equal(own.get(11), "host");
  assert.equal(own.get(10), "host");
});

// --- reattributeEmbedded directly (mutation-check follow-ups) -------------
import { reattributeEmbedded, type EmbeddedOwnerModule } from "../../../src/deps/embedded-owner.ts";

/** id, owners, factory key, other sizeable function keys, deps. Claims: a
 *  key "<pkg>:..." is claimed by <pkg>; "<a>+<b>:..." by both. */
type U = readonly [number, readonly string[], string, readonly string[], readonly number[]];
const claimOf = (k: string): string[] => (k.includes(":") ? k.slice(0, k.indexOf(":")).split("+") : []);
function run(specs: readonly U[], keys: Record<string, readonly string[]>, isBaseline: (p: string) => boolean = () => false): Map<number, string> {
  const modules: EmbeddedOwnerModule[] = specs.map(([id, owners, f, rest, deps]) => ({ localModuleId: id, depIds: deps, factoryKeys: [f], sizeableFunctionKeys: [f, ...rest].map((k) => [k]), owners }));
  const moved = reattributeEmbedded({ modules, claimants: claimOf, packageKeys: (p) => new Set(keys[p] ?? []), isBaseline, ownerLabel: (p) => `${p}@9` });
  return new Map([...moved].map(([i, r]) => [specs[i]![0], r.owners[0]!]));
}
const BIG = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
const ev = ["big+q:1", "big+q:2", "big+q:3"];

test("embedded-owner unit: embedding needs at least half of Q's target-held hashes inside P", () => {
  const specs: U[] = [[1, ["big@1"], "big:f", ev, []]];
  assert.equal(run(specs, { big: BIG, q: ["a", "b", "c", "x", "y"] }).get(1), "q@9", "3/5 = 60% embedded");
  assert.equal(run(specs, { big: BIG, q: ["a", "b", "x", "y", "z"] }).get(1), undefined, "2/5 = 40%: not embedded");
  assert.equal(run(specs, { big: BIG, q: [] }).get(1), undefined, "a package with no target-held hashes embeds nowhere");
});

test("embedded-owner unit: baseline claimants and baseline first owners never decide", () => {
  const base = (p: string): boolean => p === "q" || p === "found";
  assert.equal(run([[1, ["big@1"], "big:f", ev, []]], { big: BIG, q: ["a", "b"] }, base).get(1), undefined, "E1 evidence from a baseline claimant is ignored");
  assert.equal(run([[1, ["found@1", "big@1"], "big:f", ev, []]], { big: BIG, q: ["a", "b"] }, (p) => p === "found").get(1), "q@9", "the host is the first NON-baseline owner");
});

test("embedded-owner unit: an E1 tie goes to the alphabetically first package", () => {
  const tie = ["big+q+r:1", "big+q+r:2", "big+q+r:3"];
  assert.equal(run([[1, ["big@1"], "big:f", tie, []]], { big: BIG, q: ["a", "b"], r: ["a", "b"] }).get(1), "q@9");
});

test("embedded-owner unit: a module moved by E1 is not moved again by graph propagation", () => {
  // 1 moves to q (E1); its one dep 2 is r's and r is embedded in q too, and
  // 1's factory hash r claims: without the guard E2 would move 1 on to r.
  const specs: U[] = [
    [1, ["big@1"], "big+r:f", ev, [2]],
    [2, ["r@1"], "r:g", [], []],
  ];
  assert.equal(run(specs, { big: BIG, q: ["a", "b", "c"], r: ["a"] }).get(1), "q@9");
});

test("embedded-owner unit: E2/E3 need the embedding, all deps in Q, one dep for E2, Q-claimed importers for E3", () => {
  const keys = { big: BIG, q: ["a", "b"], other: ["z1", "z2", "z3", "z4", "z5", "z6", "z7", "z8", "z9", "z10", "z11"] };
  // shim 1 -> 2 (other's module; other is NOT embedded in big): stays big.
  assert.equal(run([[1, ["big@1"], "big+other:s", [], [2]], [2, ["other@1"], "other:x", [], []]], keys).get(1), undefined);
  // 3 requires a q module and a big module: stays big (E3 needs every dep in Q).
  const q5: U = [5, ["q@1"], "q:x", [], []];
  const b6: U = [6, ["big@1"], "big:y", [], []];
  assert.equal(run([[0, [], "app", [], [4]], [4, ["big@1"], "big+q:s", [], [3]], [3, ["big@1"], "big:m", [], [5, 6]], q5, b6], keys).get(3), undefined);
  // 7 has two q deps and a q-claimed factory, but is not a one-dep shim
  // and its importer (8) is not a q shim: stays big.
  assert.equal(run([[0, [], "app", [], [8]], [8, ["big@1"], "big:i", [], [7]], [7, ["big@1"], "big+q:s", [], [5, 9]], q5, [9, ["q@1"], "q:w", [], []]], keys).get(7), undefined);
});

test("embedded-owner: moved modules keep the host among their owners and name it in embeddedIn; unmoved ones carry no embeddedIn", () => {
  const r = matchInventory(inventory(), [sig("host", HOST), sig("lib", LIB)]);
  const at = (id: number) => r.moduleAttributions.find((m) => m.localModuleId === id)!;
  assert.equal(at(10).embeddedIn, "host");
  assert.ok(at(10).owners.includes("host@1.0.0"), "owners are reordered, never filtered");
  assert.equal(at(11).owners[0], "lib@1.0.0", "11 claims none of lib's factory hashes: labelled by lib's loaded version");
  assert.equal(at(15).embeddedIn, undefined);
  assert.equal(at(14).embeddedIn, undefined);
});
