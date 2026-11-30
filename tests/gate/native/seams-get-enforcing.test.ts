// tests/gate/native/seams-get-enforcing.test.ts
// docs/specs/27-native-side.md L3 — the `getEnforcing` anchor of the
// TurboModuleRegistry channel. Found on the held-out real-APK sweep
// (spec 27 §6, 2026-11-30): React Native's own codegen spec modules
// (`NativeAppState.js`, `NativeDeviceInfo.js`, ...) import
// `TurboModuleRegistry` by relative path, so Metro compiles
// `TurboModuleRegistry.getEnforcing("AppState")` to
// `r(d[0]).getEnforcing("AppState")` — no "TurboModuleRegistry" string
// anywhere — and every RN core TurboModule came out `native-only`.
//
// The tables below reproduce the exact string-use shape hbc2js materialises
// for such a factory on a real HBC 96 bundle (one function: `literal
// __esModule`, `property-get defineProperty`, `literal <Name>`,
// `property-get getEnforcing`). Pure join over hand-built rows — no
// fixture binary, no app name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSeams, type SeamJsTables } from "../../../src/native/seams.ts";
import type { NativeModuleRow } from "../../../src/native/schema.ts";
import type { FunctionRow, StringUseRole, StringUseRow } from "../../../src/artifact/schema.ts";

const STR = ["Object", "__esModule", "default", "defineProperty", "value", "AppState", "getEnforcing", "Clipboard", "get", "cacheKey", "Nested", "getCurrentAppState"];
const sid = (s: string): number => STR.indexOf(s);

function fnRow(fn: number, parent: number | null): FunctionRow {
  return { fn, name: null, params: 0, module: null, parent, kind: "normal", offset: 0, size: 0, rendersJsx: false };
}
function uses(fn: number, rows: readonly [StringUseRole, string][]): StringUseRow[] {
  return rows.map(([role, s], n) => ({ sid: sid(s), fn, role, n }));
}
function mod(name: string, methods: readonly string[]): NativeModuleRow {
  const cls = `Lcom/facebook/fbreact/specs/Native${name}Spec;`;
  return {
    key: `native:module:${name}`,
    jsName: name,
    kind: "turbo",
    implClass: `native:type:${cls}`,
    methods: methods.map((m) => ({ jsName: m, nativeMethod: `native:method:${cls}->${m}()V` })),
    nameEvidence: "classname",
    firstParty: null,
  };
}

const codegenFactory = (fn: number, name: string): StringUseRow[] =>
  uses(fn, [["global-name", "Object"], ["literal", "__esModule"], ["property-put", "default"], ["property-get", "defineProperty"], ["property-key", "value"], ["literal", name], ["property-get", "getEnforcing"]]);

const js: SeamJsTables = {
  strings: new Map(STR.map((s, i) => [i, s])),
  stringUses: [
    ...codegenFactory(1, "AppState"),
    ...codegenFactory(2, "Clipboard"),
    // A closure nested in an anchored factory: its literals are NOT candidates
    // (the getEnforcing anchor is direct-only, unlike the host-name anchors).
    ...uses(3, [["literal", "Nested"]]),
    // An unrelated `map.get("cacheKey")` — `get` alone never anchors.
    ...uses(4, [["property-get", "get"], ["call-arg-literal", "cacheKey"]]),
  ],
  globals: [],
  functions: [fnRow(1, null), fnRow(2, null), fnRow(3, 1), fnRow(4, null)],
};
const modules = [mod("AppState", ["getCurrentAppState"]), mod("Clipboard", []), mod("Vibration", [])];

test("a Metro-compiled codegen spec factory (r(d[0]).getEnforcing(\"X\"), no TurboModuleRegistry string) links X via the TurboModuleRegistry channel", () => {
  const rows = buildSeams(js, modules);
  for (const name of ["AppState", "Clipboard"]) {
    const row = rows.find((r) => r.jsName === name && r.jsMethod === null);
    assert.ok(row, `${name}: expected a module-level seam row`);
    assert.equal(row.status, "linked", `${name}: ${JSON.stringify(row)}`);
    assert.equal(row.channel, "TurboModuleRegistry");
    assert.deepEqual(row.native, { module: `native:module:${name}`, method: null });
    // Both sides cited: the name's own string-use, in the anchored factory.
    assert.ok(row.jsEvidence !== null && row.jsEvidence.stringUses.includes(`sid:${sid(name)}`));
  }
  assert.equal(rows.find((r) => r.jsName === "Vibration")?.status, "native-only");
});

test("the getEnforcing anchor never yields __esModule, nested-closure literals, or plain .get(\"k\") args as seams", () => {
  const names = new Set(buildSeams(js, modules).map((r) => r.jsName));
  for (const noise of ["__esModule", "Nested", "cacheKey", "getEnforcing"]) assert.ok(!names.has(noise), `unexpected seam for ${noise}`);
});
