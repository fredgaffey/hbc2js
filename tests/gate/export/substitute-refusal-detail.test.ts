// tests/gate/export/substitute-refusal-detail.test.ts — docs/specs/29-export.md
// §5.2: a package that refuses S2 (`multi-entry-package`) names WHICH
// modules are its boundary, not just how many. The motivating case is
// rn-template-0.72: react-native refuses S2 with 13 boundary modules, and
// only the ids let a reader see why (the template app enters react-native
// both at its public root and through the non-public deep path
// `react-native/Libraries/NewAppScreen`, whose vendored modules in turn
// reach RN internals such as StyleSheet/Text/View directly; see
// docs/specs/29-export.md §5.2's rn-template paragraph). Pure unit tests
// against `planSubstitutions`, no CLI/bundle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { planSubstitutions } from "../../../src/export/substitute.ts";
import type { SubstitutableModule } from "../../../src/export/substitute.ts";
import type { DepsReport, ModuleOwnership } from "../../../src/deps/report.ts";

function report(owned: Record<string, readonly number[]>, rnVersion: string | null = null): DepsReport {
  const moduleOwnership: ModuleOwnership[] = [];
  for (const [pkg, ids] of Object.entries(owned)) {
    for (const id of ids) moduleOwnership.push({ localModuleId: id, factoryFunctionIndex: id, package: pkg, version: "1.0.0", ambiguousOwnerHash: false } as ModuleOwnership);
  }
  return {
    moduleOwnership,
    confirmedDeps: Object.keys(owned).map((p) => ({ package: p, version: "1.0.0", confidence: "high", modulesCovered: 1, moduleTotal: 1, source: "db-match" })),
    reactNativeVersion: rnVersion,
  } as unknown as DepsReport;
}

function graph(edges: Record<number, readonly number[]>): SubstitutableModule[] {
  return Object.entries(edges).map(([id, deps]) => ({ id: Number(id), deps: deps.map((d) => ({ id: d, kind: "eager" as const, site: null })) }));
}

test("S2 refusal names every boundary module id, numerically sorted", () => {
  // app 0 enters pkg at 100 and at 9 (a deep path); 50 is interior.
  const plan = planSubstitutions(report({ pkg: [9, 50, 100] }), graph({ 0: [100, 9], 100: [50], 9: [50], 50: [] }), "safe");
  assert.deepEqual(plan.substitutions, []);
  const rows = plan.unresolved.filter((u) => u.kind === "multi-entry-package");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.detail, "pkg: 2 boundary module(s) [9, 100] (S2 requires exactly 1); sub-path unknown, staying vendored");
});

test("S2 refusal with zero boundary modules says so with an empty list", () => {
  // Nothing outside own(P) ever reaches it (e.g. only the prelude runs it).
  const plan = planSubstitutions(report({ pkg: [5, 6] }), graph({ 0: [], 5: [6], 6: [] }), "safe");
  const row = plan.unresolved.find((u) => u.kind === "multi-entry-package");
  assert.equal(row?.detail, "pkg: 0 boundary module(s) [] (S2 requires exactly 1); sub-path unknown, staying vendored");
});

test("rn-template shape: react-native entered at its root and through a vendored deep-path module refuses S2 and lists both kinds of entry", () => {
  // 0 = app index, 422 = App.tsx, 423 = NewAppScreen (deep path, unattributed),
  // 1 = react-native root, 195 = StyleSheet (reached only from 423).
  const plan = planSubstitutions(
    report({ "react-native": [1, 195, 300] }, "0.72.17"),
    graph({ 0: [1, 422], 422: [1, 423], 423: [195], 1: [195, 300], 195: [], 300: [] }),
    "safe",
  );
  assert.deepEqual(plan.substitutions, []);
  assert.equal(plan.replacedModules.size, 0);
  const row = plan.unresolved.find((u) => u.kind === "multi-entry-package");
  assert.equal(row?.detail, "react-native: 2 boundary module(s) [1, 195] (S2 requires exactly 1); sub-path unknown, staying vendored");
});
