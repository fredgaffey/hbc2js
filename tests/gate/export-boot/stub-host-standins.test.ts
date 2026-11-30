// docs/specs/33-export-boot.md (0.1.2 apps), spec 31 §4.2 stub-host additions
// found booting an Expo/Ignite original (hbc96):
// (1) expo-constants builds `Constants` as `{ ...ExponentConstants }`; the host
//     stub served constants through its `get` trap only, so the spread was {}
//     and `executionEnvironment` read undefined, which sent expo-linking's
//     createURL into removeScheme(undefined) ("replace of undefined").
// (2) The Hermes RN ships (>= 0.74) has a native TextEncoder that Expo's
//     runtime reads bare; the standalone v96 CLI lacks it.
// (3) An export tree made without --instrument=modules boots silently (0
//     factories) and read as DIVERGENT `export <end>`; it is now an up-front
//     INCONCLUSIVE naming the fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import { bootTrace } from "../../../src/harness/boot-equiv.ts";
import { exportBootProof } from "../../../src/harness/export-boot.ts";
import { deriveNativeManifest } from "../../../src/harness/native-manifest.ts";
import type { NativeManifest } from "../../../src/harness/native-manifest.ts";

function vmOrSkip(t: TestContext): boolean {
  if (findAllHermesVms().length === 0) {
    t.skip("no Hermes VM");
    return false;
  }
  return true;
}

const NATIVES = { schema: "boot-native/1", present: { ExpoModulesCore: {}, ExponentConstants: { executionEnvironment: "bare", appOwnership: null, platform: { android: {} } } } } as unknown as NativeManifest;

test("0.1.2 apps: native-module constants are own enumerable properties (spread / Object.keys see them), per stub", (t) => {
  if (!vmOrSkip(t)) return;
  const src = `
    var legacy = globalThis.nativeModuleProxy.ExponentConstants;
    var c = Object.assign({}, legacy);
    var rest = (function (o) { var { appOwnership, ...others } = o; return others; })(legacy);
    if (c.executionEnvironment !== "bare" || rest.executionEnvironment !== "bare") throw new Error("spread lost constants: " + JSON.stringify(c));
    if (Object.keys(legacy).indexOf("platform") < 0) throw new Error("keys: " + Object.keys(legacy));
    globalThis.__turboModuleProxy("ExpoModulesCore").installModules();
    var jsi = globalThis.expo.modules.ExponentConstants;
    if (Object.assign({}, jsi).executionEnvironment !== "bare") throw new Error("expo.modules spread lost constants");
    jsi.platform.android.mutated = 1;
    if (legacy.platform.android.mutated !== undefined) throw new Error("constants shared between stubs");
    if (typeof legacy.getConstants !== "function" || legacy.getConstants().executionEnvironment !== "bare") throw new Error("getConstants");
  `;
  const r = bootTrace(src, { seed: 0, natives: NATIVES });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

test("0.1.2 apps: a VM without TextEncoder gets a UTF-8 stand-in (encode, encodeInto, encoding)", (t) => {
  if (!vmOrSkip(t)) return;
  const src = `
    var e = new TextEncoder();
    var b = Array.prototype.slice.call(e.encode("a\\u00e9\\u20ac\\ud83d\\ude00\\ud800"));
    var want = [0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0xef, 0xbf, 0xbd];
    if (JSON.stringify(b) !== JSON.stringify(want)) throw new Error("encode " + JSON.stringify(b));
    if (e.encoding !== "utf-8" || e.encode().length !== 0) throw new Error("encoding / empty");
    var d = new Uint8Array(4), r = e.encodeInto("a\\u20ac\\u00e9", d);
    if (r.read !== 2 || r.written !== 4 || d[1] !== 0xe2) throw new Error("encodeInto " + JSON.stringify(r));
    if (Object.keys(globalThis).indexOf("TextEncoder") >= 0) throw new Error("TextEncoder must not be enumerable");
  `;
  const r = bootTrace(src, { seed: 0 });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

test("0.1.2 apps: an un-instrumented export tree is INCONCLUSIVE up front, naming --instrument=modules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-uninstr-"));
  mkdirSync(join(dir, "src", "_hbc"), { recursive: true });
  writeFileSync(join(dir, "src", "_hbc", "registry.js"), "var modules = {};\n");
  writeFileSync(join(dir, "EXPORT.json"), JSON.stringify({ source: { hbcVersion: 96 }, modules: [] }));
  // The original need not exist: the check precedes the (slow) control.
  const r = await exportBootProof(join(dir, "missing.hbc"), dir);
  assert.equal(r.verdict, "INCONCLUSIVE");
  assert.match(r.reason ?? "", /not instrumented.*--instrument=modules/);
});

test("0.1.2 apps: a decompiled lookup called through a register alias is rule-3 evidence (expo-font's ExpoFontLoader)", () => {
  const src = `__d(function(g,r,i,a,m,e,d){ if (typeof globalThis.window === "undefined") { r1 = {}; } else {\n r3 = r(d[0]).requireNativeModule;\n r1 = r3("ExpoFontLoader"); } },7,[6]);`;
  assert.ok("ExpoFontLoader" in deriveNativeManifest(src).present);
  // The optional lookup through an alias stays a probe, not a requirement.
  assert.ok(!("ExpoFontLoader" in deriveNativeManifest(src.replace("requireNativeModule", "requireOptionalNativeModule")).present));
});

// bootgaps-1130 (corpus a19, a22): Expo's `export const ExpoFetchModule =
// requireNativeModule("ExpoFetchModule")`, decompiled: the name is hoisted
// into a register that first serves as the defineProperty key, several
// statements before the call. Rule 3 never saw the literal, so the module
// was absent and requireNativeModule threw at boot.
const EXPO_FETCH_READABLE = `__d(function _fn271(a1, a2, a3, a4, a5, a6, a7) {
      let r6 = a6;
      let r4 = "__esModule";
      Object.defineProperty(r6, r4, {value: true});
      let r5 = Object;
      let obj = {enumerable: true, get: function get() { return _e337_0; }};
      let r3 = "ExpoFetchModule";
      r5.defineProperty(r6, r3, obj);
      let r4_2 = a7[0];
      let r0 = undefined;
      let requireNativeModule = a2(r4_2).requireNativeModule;
      let requireNativeModule2 = requireNativeModule(r3);
      _e337_0 = requireNativeModule2;
      return r0;
}, 269, [270]);`;

test("bootgaps-1130 a19/a22: requireNativeModule(reg) with the name hoisted statements earlier is rule-3 evidence", () => {
  assert.ok("ExpoFetchModule" in deriveNativeManifest(EXPO_FETCH_READABLE).present);
  // A register reassigned to something else before the call is not that name.
  const re = EXPO_FETCH_READABLE.replace("let r4_2 = a7[0];", "r3 = a7[1];");
  assert.ok(!("ExpoFetchModule" in deriveNativeManifest(re).present));
});

// bootgaps-1130 (corpus a23): a localization library binds
// `NativeModules.ReactLocalization`, only logs "Did you run 'react-native
// link'?" when it is missing, then reads `.language` at module eval: a
// library that names its own linking step needs its module. (corpus a21):
// expo-localization's ExpoLocalization is present but its locale constants
// (`locales`, `locale`, ...) and sync getters (`getLocales()`) were undefined.
const LOCALIZATION_LINK_HINT = `__d(function _fn8810(a1, a2, a3, a4, a5, a6, a7) {
      L2: {
        r5 = r5.NativeModules.ReactLocalization;
        _e2904_0 = r5;
        if (r5) {
          break L2;
        }
        r6 = console;
        r4 = "Something went wrong initializing the native ReactNativeLocalization module.\\nPlease check your configuration.\\nDid you run 'react-native link'?";
        r4 = r6.error(r4);
        break L2;
      }
}, 885, [1]);`;

test("bootgaps-1130 a23: a NativeModules.X bind whose fallback names the linking step is required", () => {
  assert.ok("ReactLocalization" in deriveNativeManifest(LOCALIZATION_LINK_HINT).present);
  assert.ok(!("ReactLocalization" in deriveNativeManifest(LOCALIZATION_LINK_HINT.replace(/Did you run[^"]*/, "ok")).present));
});

test("bootgaps-1130 a21/a23: localization modules answer with a device locale (constants and sync getters); PerformanceObserver entry types", (t) => {
  if (!vmOrSkip(t)) return;
  const natives = { schema: "boot-native/1", present: deriveNativeManifest(`requireNativeModule("ExpoModulesCore"); requireNativeModule("ExpoLocalization"); getEnforcing("RNLocalize"); getEnforcing("NativePerformanceObserverCxx"); ${LOCALIZATION_LINK_HINT}`).present } as unknown as NativeManifest;
  const src = `
    globalThis.__turboModuleProxy("ExpoModulesCore").installModules();
    var L = globalThis.expo.modules.ExpoLocalization;
    var tags = L.locales.map(function (x) { return x; });
    if (tags[0] !== "en-US" || L.locale !== "en-US" || L.isoCurrencyCodes.length < 1) throw new Error("expo constants " + JSON.stringify(tags));
    if (L.getLocales()[0].languageCode !== "en" || L.getCalendars()[0].calendar !== "gregory") throw new Error("expo getters");
    if (globalThis.nativeModuleProxy.ReactLocalization.language.replace(/_/g, "-") !== "en-US") throw new Error("language");
    var R = globalThis.__turboModuleProxy("RNLocalize");
    if (R.getConstants().locales[0].languageTag !== "en-US" || R.getLocales()[0].countryCode !== "US") throw new Error("RNLocalize");
    // RN core's PerformanceObserver maps its supported entry types at module eval (a21).
    if (globalThis.__turboModuleProxy("NativePerformanceObserverCxx").getSupportedPerformanceEntryTypes().map(String).join() !== "1,2,3") throw new Error("entry types");
  `;
  const r = bootTrace(src, { seed: 0, natives });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

// a05reg-1130 (corpus a05): an app's own legacy module exposing build
// constants (`NativeModules.BuildConfigModule.APP_LANGUAGE`) read on a stub
// module gave a recording host function, not a value; the app's
// `resolveLanguage(fn)` then threw `undefined is not a function` at `.split`.
// Silent until #37613 made a boot-phase reportFatalError end the boot. An
// unknown constant-named (SCREAMING_CASE) property of a stub module reads
// undefined, as an absent constant; camelCase names stay callable methods.
test("a05reg-1130: an unknown SCREAMING_CASE constant on a stub native module reads undefined, methods stay callable", (t) => {
  if (!vmOrSkip(t)) return;
  const natives = { schema: "boot-native/1", present: { BuildConfigModule: null, SettingsModule: { THEME: "dark" } } } as unknown as NativeManifest;
  const src = `
    var B = nativeModuleProxy.BuildConfigModule;
    var lang = B && B.APP_LANGUAGE;
    if (lang !== undefined) throw new TypeError("APP_LANGUAGE read " + typeof lang);
    var tag = (lang ?? "en-US").split("-")[0];
    if (tag !== "en") throw new Error("tag " + tag);
    if (typeof B.setAppLanguage !== "function" || typeof B.URL_v2 !== "function") throw new Error("methods must stay callable");
    if (nativeModuleProxy.SettingsModule.THEME !== "dark") throw new Error("a manifest constant is still served");
  `;
  const r = bootTrace(src, { seed: 0, natives });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});
