// docs/specs/33-export-boot.md (0.1.2 apps): native-module evidence in a
// DECOMPILED original (an `.hbc` input, no Metro text). The decompiler hoists
// string arguments into registers and lowers `?.` / `||` chains to explicit
// assignments, so the Metro-text shapes of native-manifest.ts's rules missed
// three real apps' modules (Expo `ExpoLinking`, `@react-native-async-storage`).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import { bootTrace } from "../../../src/harness/boot-equiv.ts";
import { bundleEvidence, deriveNativeManifest, overrideFor } from "../../../src/harness/native-manifest.ts";

function vmOrSkip(t: TestContext): boolean {
  if (findAllHermesVms().length > 0) return true;
  t.skip("no Hermes VM");
  return false;
}

// expo-modules-core's ensureNativeModulesAreInstalled + an Expo module's own
// spec, as hbc2js decompiles them (Ignite app, factories 269 and 960).
const EXPO = [
  `__d(function(g,r,i,a,m,e,d){var t,u,l;e:try{t=(u=f.TurboModuleRegistry.get("ExpoModulesCore"))==(t=null)?t:u.installModules();break e}catch(t){l=t}},268,[6]);`,
  `__d(function(g,r,i,a,m,e,d){var p=(0,u(l[0]).requireNativeModule)("ExpoLinking");return _.default=p,c},960,[269]);`,
].join("\n");

// @react-native-async-storage's lookup chain, decompiled (BlueWallet factory 1239).
const ASYNC_STORAGE = `__d(function(o,t,u,l,s,c,y){var R,M,L,b;(b=v(N[0])).TurboModuleRegistry?((R=b.TurboModuleRegistry.get("PlatformLocalStorage"))||(L="RNC_AsyncSQLiteDBStorage",R=b.TurboModuleRegistry.get(L)),R||(L="RNCAsyncStorage",R=b.TurboModuleRegistry.get(L)),M=R):((M=b.NativeModules.PlatformLocalStorage)||(M=(R=b.NativeModules).RNC_AsyncSQLiteDBStorage),M=M||(R=b.NativeModules).RNCAsyncStorage),R=!M;if(R)throw new Error("[@RNC/AsyncStorage]: NativeModule: AsyncStorage is null.")},1239,[3]);`;

test("0.1.2 apps: a decompiled `get(X)==null?…:u.installModules()` installer is required, and any required Expo module implies ExpoModulesCore", () => {
  const ev = bundleEvidence(EXPO);
  assert.ok(ev.required.has("ExpoModulesCore"), "the decompiled installer shape is evidence");
  assert.ok(ev.required.has("ExpoLinking"));
  // Without the installer factory, a required Expo module still implies the
  // JSI installer that provides it (expo-modules-core is its native half).
  const only = deriveNativeManifest(EXPO.split("\n")[1]!);
  assert.ok("ExpoModulesCore" in only.present, "requireNativeModule('X') implies ExpoModulesCore");
});

test("0.1.2 apps: a decompiled lookup chain (string hoisted into a register) keeps its tail module; the probes stay absent", () => {
  const ev = bundleEvidence(ASYNC_STORAGE);
  assert.ok(ev.required.has("RNCAsyncStorage"), [...ev.required].join(","));
  const m = deriveNativeManifest(ASYNC_STORAGE);
  assert.ok("RNCAsyncStorage" in m.present);
  for (const n of ["PlatformLocalStorage", "RNC_AsyncSQLiteDBStorage"]) assert.ok(!(n in m.present), `${n} absent`);
});

test("0.1.2 apps: an Expo module boots from a decompiled original (installModules reached, expo.modules answers it)", (t) => {
  if (!vmOrSkip(t)) return;
  const src = `
    var TurboModuleRegistry = { get: function (n) { return globalThis.__turboModuleProxy(n); } };
    var u, t;
    t = (u = TurboModuleRegistry.get("ExpoModulesCore")) == (t = null) ? t : u.installModules();
    var mod = globalThis.expo && globalThis.expo.modules && globalThis.expo.modules.ExpoLinking;
    if (!mod) throw new Error("Cannot find native module 'ExpoLinking'");
  `;
  const r = bootTrace(src, { seed: 0, natives: deriveNativeManifest(EXPO.split("\n")[1]!) });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

test("0.1.2 apps: a boot-native.json that names only an Expo module makes it reachable (implies ExpoModulesCore)", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-boot-native-"));
  writeFileSync(join(dir, "boot-native.json"), JSON.stringify({ present: { ExpoLinking: { initialUrl: null } } }));
  const ov = overrideFor(join(dir, "app.hbc"));
  assert.ok(ov !== undefined);
  // expo-modules-core shipped, its lookup in a probe-only shape (no rule-3
  // evidence of its own): an app that bundles expo-modules-core links it.
  const m = deriveNativeManifest(`__d(function(g,r,i,a,m,e,d){var o=(()=>{try{return n.get("ExpoModulesCore")}catch{return null}})()},5,[]);`, ov);
  assert.ok("ExpoLinking" in m.present);
  assert.ok("ExpoModulesCore" in m.present, "expo-modules-core in the bundle means its native half is linked");
});

test("0.1.2 apps: an Expo-built app reads an embedded app config (expo-linking throws at module eval without one); boot-native.json can supply the real one", () => {
  const src = `__d(function(g,r,i,a,m,e,d){var c=(0,r(d[0]).requireOptionalNativeModule)('ExponentConstants')},15,[6]);\n__d(function(g,r,i,a,m,e,d){var x=r(d[0]).default.expoConfig},16,[15]);`;
  assert.deepEqual(deriveNativeManifest(src).present.ExponentConstants!.manifest, { name: "app", slug: "app", scheme: "hbc2jsboot", android: { package: "com.hbc2js.boot" } });
  const real = { name: "Real", slug: "real", scheme: "real" };
  assert.deepEqual(deriveNativeManifest(src, { present: { ExponentConstants: { manifest: real } } }).present.ExponentConstants!.manifest, real);
  // A bare app that never reads expoConfig keeps the bare default.
  assert.equal(deriveNativeManifest(src.replace("default.expoConfig", "default.sessionId")).present.ExponentConstants!.manifest, null);
});

test("0.1.2 apps: a decompiled library spec module (`…(\"X\");return _.default=p,c},id,[`) is present; an assigned-argument optional probe is not", () => {
  const src = [
    `__d(function(g,r,i,a,m,e,d){Object.defineProperty(_,"__esModule",{value:!0});var c=void 0;_.default=c;var p=(0,t(v[0]).requireOptionalNativeModule)("ExponentConstants");return _.default=p,c},551,[269]);`,
    `__d(function(g,r,i,a,m,e,d){var O=A[2];O=(0,(O=S(O)).requireOptionalNativeModule)(O="ExpoUpdates"),E=O;return c},552,[269]);`,
  ].join("\n");
  const m = deriveNativeManifest(src);
  assert.ok("ExponentConstants" in m.present);
  assert.ok(!("ExpoUpdates" in m.present));
});

test("0.1.2 apps: the readable whole-file decompile's spec module (`let v = requireOptionalNativeModule(\"X\"); list[\"default\"] = v; return r0; }`) is present", () => {
  const src = `function _fn5723(a1, a2, a3, a4, a5, a6, a7) {
      let list = a6;
      Object.defineProperty(list, "__esModule", {value: true});
      let r0 = undefined;
      list["default"] = r0;
      let requireOptionalNativeModule = a2(a7[0]).requireOptionalNativeModule;
      let requireOptionalNativeModule2 = requireOptionalNativeModule("ExponentConstants");
      list["default"] = requireOptionalNativeModule2;
      return r0;
    }
    function _fn5724(a1, a2) { let u = a2(0).requireOptionalNativeModule("ExpoUpdates"); if (u) { u.x(); } return u; }`;
  const m = deriveNativeManifest(src);
  assert.ok("ExponentConstants" in m.present);
  assert.ok(!("ExpoUpdates" in m.present));
});

// The same chain in the readable decompile `equiv --boot` boots (statements in
// labelled blocks; the name hoisted by its own statement).
const ASYNC_STORAGE_READABLE = `__d(function _fn1240(a1, a2, a3, a4, a5, a6, a7) {
      let r0, r1, r3, r5, r7, r9;
      L0: {
        r5 = a2(a7[0]);
        if (r5.TurboModuleRegistry) {
          L1: {
            r3 = r5.TurboModuleRegistry.get("PlatformLocalStorage");
            if (r3) {
              break L1;
            }
            r9 = r5.TurboModuleRegistry;
            r7 = "RNC_AsyncSQLiteDBStorage";
            r3 = r9.get(r7);
            break L1;
          }
          L2: {
            if (r3) {
              break L2;
            }
            r9 = r5.TurboModuleRegistry;
            r7 = "RNCAsyncStorage";
            r3 = r9.get(r7);
            break L2;
          }
          r1 = r3;
          break L0;
        }
        L3: {
          r1 = r5.NativeModules.PlatformLocalStorage;
          if (r1) {
            break L3;
          }
          r3 = r5.NativeModules;
          r1 = r3.RNC_AsyncSQLiteDBStorage;
          break L3;
        }
        r1 = r1 || (r3 = r5.NativeModules, r3.RNCAsyncStorage);
        break L0;
      }
      r3 = !r1;
      a6["default"] = r1;
    }, 1239, [3]);`;

test("0.1.2 apps: the readable decompile's lookup chain (labelled blocks, hoisting statement) keeps its tail module", () => {
  const ev = bundleEvidence(ASYNC_STORAGE_READABLE);
  assert.ok(ev.required.has("RNCAsyncStorage"), [...ev.required].join(","));
  const m = deriveNativeManifest(ASYNC_STORAGE_READABLE);
  assert.ok("RNCAsyncStorage" in m.present);
  for (const n of ["PlatformLocalStorage", "RNC_AsyncSQLiteDBStorage"]) assert.ok(!(n in m.present), `${n} absent`);
});

// 0.1.2 corpus stub-host gaps, as the readable decompile of each original
// renders them.

// a06 (Notifee, factory 494/496): the module config names the native module;
// the getter reads `NativeModules[config.nativeModuleName]` and throws.
const NOTIFEE_CONFIG = `__d(function _fn5530(a1, a2, a3, a4, a5, a6, a7) {
    r7 = {};
    r8 = r4(r8);
    r8 = r8.version;
    r7.version = r8;
    r8 = "NotifeeApiModule";
    r7.nativeModuleName = r8;
    r11 = 2;
}, 494, [1]);`;

test("corpus a06: a library config's nativeModuleName (Invertase NativeModule base) is required; compact `nativeModuleName:\"X\"` too", () => {
  assert.ok(bundleEvidence(NOTIFEE_CONFIG).required.has("NotifeeApiModule"));
  assert.ok(bundleEvidence(`__d(function(g,r,i,a,m,e,d){var c={version:"7.9.0",nativeModuleName:"NotifeeApiModule"}},494,[]);`).required.has("NotifeeApiModule"));
  // A different register on the hoisting line is not the same name.
  assert.ok(!bundleEvidence(`r8 = "Other";\n r7.nativeModuleName = r9;`).required.has("Other"));
});

// a08 (RN 0.66, async-storage 1.x): a NativeModules-only property chain.
const ASYNC_STORAGE_LEGACY = `__d(function _fn10954(a1, a2, a3, a4, a5, a6, a7) {
  let r0, r1, list, NativeModules;
  L0: {
    list = a6;
    NativeModules = a2(a7[0]).NativeModules;
    r1 = NativeModules.PlatformLocalStorage;
    if (r1) {
      break L0;
    }
    r1 = NativeModules.RNC_AsyncSQLiteDBStorage;
    break L0;
  }
  L1: {
    if (r1) {
      break L1;
    }
    r1 = NativeModules.RNCAsyncStorage;
    break L1;
  }
  list["default"] = r1;
  return r0;
}, 946, [5]);`;

test("corpus a08: the tail of a legacy NativeModules.A || .B || .C chain is required; the probes stay absent", () => {
  const ev = bundleEvidence(ASYNC_STORAGE_LEGACY);
  assert.ok(ev.required.has("RNCAsyncStorage"));
  assert.ok(!ev.required.has("PlatformLocalStorage") && !ev.spec.has("PlatformLocalStorage"));
  assert.ok(!ev.required.has("RNC_AsyncSQLiteDBStorage"));
  const compact = bundleEvidence(`__d(function(o,t,u,l,s,c,y){var R,M,b;b=v(N[0]);(M=b.NativeModules.PlatformLocalStorage)||(M=(R=b.NativeModules).RNC_AsyncSQLiteDBStorage),M=M||(R=b.NativeModules).RNCAsyncStorage,R=!M;c.default=M},946,[5]);`);
  assert.ok(compact.required.has("RNCAsyncStorage"));
  assert.ok(!compact.required.has("RNC_AsyncSQLiteDBStorage"));
  // A guard read is not evidence.
  assert.ok(!bundleEvidence(`__d(function(g,r,i,a,m,e,d){if(r(d[0]).NativeModules.Foo&&x)y()},1,[]);`).required.has("Foo"));
});

// a09 (react-native-blob-util's spec, factory 1003): `export default
// TurboModuleRegistry.get("X")` as a live binding read by a default getter.
const BLOB_UTIL_SPEC = `__d(function _fn1005(a1, a2, a3, a4, a5, a6, a7) {
      let _e1130_0;
      let r6 = a6;
      Object.defineProperty(r6, "default", {enumerable: true, get: function get() {
        // fn#6477 "get"
        "use strict";
        return _e1130_0;
      }});
      let r3 = a7[0];
      let r0 = undefined;
      let TurboModuleRegistry = a2(r3).TurboModuleRegistry;
      let get2 = TurboModuleRegistry.get("ReactNativeBlobUtil");
      _e1130_0 = get2;
      return r0;
    }, 1003, [3]);`;

test("corpus a09: a spec module exported as a live binding (default getter) is present", () => {
  assert.ok(bundleEvidence(BLOB_UTIL_SPEC).spec.has("ReactNativeBlobUtil"));
  // Stored into a variable no getter returns: not a spec export.
  assert.ok(!bundleEvidence(BLOB_UTIL_SPEC.replace("return _e1130_0;", "return other;")).spec.has("ReactNativeBlobUtil"));
});

// a08 (reanimated 2's NativeReanimated, factory 1428): the default export is
// `NativeModules.ReanimatedModule` read through a register, inside a
// labelled block whose other arm is the web mock.
const REANIMATED2_SPEC = `__d(function _fn15378(a1, a2, a3, a4, a5, a6, a7) {
  L0: {
    r4 = r4.nativeShouldBeMock;
    r4 = r4();
    if (r4) {
      r1 = r3["default"];
      break L0;
    }
    r1 = r1.NativeModules;
    r1 = r1.ReanimatedModule;
    break L0;
  }
  list["default"] = r1;
  return r0;
}, 1428, [1, 5, 1429, 1430]);`;

test("corpus a08: a spec module exporting NativeModules.X through a register (reanimated 2) is present", () => {
  assert.ok(bundleEvidence(REANIMATED2_SPEC).spec.has("ReanimatedModule"));
  // Read but not exported at the factory end: not a spec module.
  assert.ok(!bundleEvidence(REANIMATED2_SPEC.replace('list["default"] = r1;', "use(r1);")).spec.has("ReanimatedModule"));
});

// corpus a08 (reanimated 2.0-2.2, factories 1460/1463): NativeReanimated reads
// the JSI host object the native side installs before any JS runs
// (`global.__reanimatedModuleProxy`, no installTurboModule() in this line),
// then 1463 calls `.installCoreFunctions(...)` on it at module eval. A
// native-module entry cannot cover a JSI global: the manifest names it, and
// the stub host stands in one recording host object, on both sides.
const REANIMATED2_PROXY_READABLE = `__d(function _fn15837(a1, a2, a3, a4, a5, a6, a7) {
  let r5 = a2;
  let r2 = a6;
  let r0 = undefined;
  Object.defineProperty(r2, "__esModule", {value: true});
  let r3_9 = a1;
  let r3_10 = r3_9.__reanimatedModuleProxy;
  _e4868_2 = r3_10;
  r2.NativeReanimated = r0;
  return r0;
}, 1460, [1, 12, 13]);`;

test("corpus a08: a read JSI global `__<x>ModuleProxy` with no installer in the bundle is in the manifest", () => {
  assert.deepEqual(deriveNativeManifest(REANIMATED2_PROXY_READABLE).jsiGlobals, ["__reanimatedModuleProxy"]);
  // reanimated >= 2.3 installs it itself (installTurboModule; the host's hook
  // stands it in then), so the bundle's own installer keeps it out.
  const installs = REANIMATED2_PROXY_READABLE + `\n__d(function(g,r,i,a,m,e,d){var R=r(d[0]).NativeModules.ReanimatedModule;R&&R.installTurboModule()},1459,[]);`;
  assert.equal(deriveNativeManifest(installs).jsiGlobals, undefined);
  // An assignment is not a read; the host's own __turboModuleProxy is not one.
  assert.equal(deriveNativeManifest(`global.__fooModuleProxy = x; y = global.__turboModuleProxy;`).jsiGlobals, undefined);
});

test("corpus a08: the stub host stands in a manifest JSI global, and its methods are recording host calls", (t) => {
  if (!vmOrSkip(t)) return;
  const src = `
    var proxy = globalThis.__reanimatedModuleProxy;
    if (proxy === undefined) throw new Error("Cannot read property 'installCoreFunctions' of undefined");
    proxy.installCoreFunctions(function () {});
    // reanimated 2.0-2.2 \`runOnUI(worklet)\` is \`makeShareable(worklet)\`, then
    // called (a08's next throw: "Object is not a function"): a JSI host value
    // can be a host function, so the stand-in's results are callable.
    proxy.makeShareable(function () {})();
  `;
  const r = bootTrace(src, { seed: 0, natives: deriveNativeManifest(REANIMATED2_PROXY_READABLE) });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
  assert.ok(JSON.stringify(r.trace).includes("__reanimatedModuleProxy.installCoreFunctions"), "the call is recorded");
});

// a02 (Re.Pack's NativeScriptManager, webpack factory 95462): the default
// getter is a named function declaration (`function _fn6551() { return
// _e2980_2; }`) passed by register (`get: r3`), and the factory ends
// `_e2980_2 = r1; return r0;` after a TurboModuleRegistry.get("X"). Without
// it the original throws "repack react-native module was not found.".
const REPACK_SPEC = `function _fn6548(a1, a2, a3) {
  let r0, r1, r3, r4;
  let _e2980_2;
  function _fn6551() {
    // fn#6551 "get default"
    return _e2980_2;
  }
  r3 = _fn6551;
  Object.defineProperty(a2, "default", {get: r3, enumerable: true, configurable: true});
  r1 = a3(91585);
  r4 = r1.TurboModuleRegistry;
  r1 = r4.get("ScriptManager");
  _e2980_2 = r1;
  return r0;
}`;

test("corpus a02: a webpack spec module whose default getter is a named function is present", () => {
  assert.ok(bundleEvidence(REPACK_SPEC).spec.has("ScriptManager"));
  // A named function returning something else is not the getter.
  assert.ok(!bundleEvidence(REPACK_SPEC.replace("return _e2980_2;", "return other;")).spec.has("ScriptManager"));
});

// corpus a15 (reanimated 3, RN 0.71, finding
// boot-stub-missing-reanimated-native-part-a15): the original's decompile
// stores the legacy-bridge lookup in a local and calls the JSI installer on
// it in the next statement (`R = b.NativeModules.ReanimatedModule;
// R?.installTurboModule();`), then throws "The native part of Reanimated
// doesn't seem to be initialized" when `global.__reanimatedModuleProxy` is
// still undefined. The installer's module is present, so the host's
// installTurboModule hook stands the proxy in.
const REANIMATED3_INSTALL = `__d(function _fn16000(a1, a2, a3, a4, a5, a6, a7) {
  const _e1872_0 = globalThis;
  const _e1872_5 = {NativeModules: nativeModuleProxyShim()};
  L1: {
    let r4_2 = _e1872_0.__reanimatedModuleProxy;
    if (r4_2 !== undefined) {
      break L1;
    }
    let ReanimatedModule = _e1872_5.NativeModules.ReanimatedModule;
    ReanimatedModule?.installTurboModule();
  }
  if (_e1872_0.__reanimatedModuleProxy === undefined) throw new Error("[Reanimated] The native part of Reanimated doesn't seem to be initialized.");
  globalThis.__reanimatedOk = typeof _e1872_0.__reanimatedModuleProxy.installCoreFunctions;
}, 1600, []);`;

test("corpus a15: a lookup stored in a local and installed next statement (reanimated 3) is present", () => {
  assert.ok(bundleEvidence(REANIMATED3_INSTALL).required.has("ReanimatedModule"));
  // …the readable decompile's null-guarded form.
  const guarded = REANIMATED3_INSTALL.replace("ReanimatedModule?.installTurboModule();", "if (ReanimatedModule == null) {\n      break L1;\n    }\n    ReanimatedModule.installTurboModule();");
  assert.ok(bundleEvidence(guarded).required.has("ReanimatedModule"));
  // A local that is merely read, never installed: not evidence.
  assert.ok(!bundleEvidence(REANIMATED3_INSTALL.replace("ReanimatedModule?.installTurboModule();", "use(ReanimatedModule);")).required.has("ReanimatedModule"));
  // Another local's installer does not make this lookup required.
  assert.ok(!bundleEvidence(REANIMATED3_INSTALL.replace("ReanimatedModule?.installTurboModule();", "Other?.installTurboModule();")).required.has("ReanimatedModule"));
});

test("corpus a15: with the installer's module present the stub host installs __reanimatedModuleProxy, so reanimated 3 boots", (t) => {
  if (!vmOrSkip(t)) return;
  const src = `
    var NativeModules = globalThis.nativeModuleProxy;
    var ReanimatedModule = NativeModules.ReanimatedModule;
    ReanimatedModule?.installTurboModule();
    if (globalThis.__reanimatedModuleProxy === undefined) throw new Error("[Reanimated] The native part of Reanimated doesn't seem to be initialized.");
    globalThis.__reanimatedModuleProxy.installCoreFunctions(function () {});
  `;
  const r = bootTrace(src, { seed: 0, natives: deriveNativeManifest(REANIMATED3_INSTALL) });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
  assert.ok(JSON.stringify(r.trace).includes("__reanimatedModuleProxy.installCoreFunctions"), "the call is recorded");
});

// corpus a15, next stop: reanimated 3's checkCppVersion reads
// `global._REANIMATED_VERSION_CPP` (the native part's version, set by its
// installer) and throws when it is undefined or differs from the bundle's own
// `jsVersion` module (`r2.jsVersion = r1;` with `r1 = "3.3.0"` hoisted). The
// manifest carries the bundle's jsVersion as that global's value.
const REANIMATED3_VERSION = `__d(function _fn8772(a1, a2, a3, a4, a5, a6, a7) {
  let r2 = a6;
  let r0 = undefined;
  r2.jsVersion = r0;
  let r1 = "3.3.0";
  r2.jsVersion = r1;
  return r0;
}, 541, []);
__d(function _fn8770(a1, a2, a3, a4, a5, a6, a7) {
  let _REANIMATED_VERSION_CPP = globalThis._REANIMATED_VERSION_CPP;
  if (_REANIMATED_VERSION_CPP === undefined) throw new Error("[Reanimated] Couldn't determine the version of the native part of Reanimated.");
  if (_REANIMATED_VERSION_CPP !== a2(541).jsVersion) throw new Error("[Reanimated] Mismatch between JavaScript part and native part of Reanimated");
}, 539, []);`;

test("corpus a15: reanimated 3's native version global is the bundle's own jsVersion", (t) => {
  assert.deepEqual(deriveNativeManifest(REANIMATED3_VERSION).jsiValues, { _REANIMATED_VERSION_CPP: "3.3.0" });
  // Minified: \`e.jsVersion='3.2.1'\`.
  assert.deepEqual(deriveNativeManifest(`e.jsVersion='3.2.1';var v=global._REANIMATED_VERSION_CPP;`).jsiValues, { _REANIMATED_VERSION_CPP: "3.2.1" });
  // No read of the global (reanimated 2): nothing to stand in.
  assert.equal(deriveNativeManifest(REANIMATED3_VERSION.replace(/globalThis\._REANIMATED_VERSION_CPP/, "x")).jsiValues, undefined);
  if (!vmOrSkip(t)) return;
  const src = `var __m = {}; __m.jsVersion = "3.3.0";
    if (globalThis._REANIMATED_VERSION_CPP !== __m.jsVersion) throw new Error("[Reanimated] Couldn't determine the version of the native part of Reanimated.");`;
  const r = bootTrace(src, { seed: 0, natives: deriveNativeManifest(REANIMATED3_VERSION) });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

// a21reg-1130 (corpus a21): the readable decompile now writes a call through
// a computed callee as `Reflect.apply(callee, this, [args])`; Expo's
// `requireNativeModule("ExpoLocalization")` came out as
// `Reflect.apply(a2(a7[0]).requireNativeModule, r0, ["ExpoLocalization"])`,
// the manifest missed it, and the boot threw `Cannot find native module`.
test("corpus a21: a lookup written as Reflect.apply(<x>.requireNativeModule, this, [\"X\"]) is required", () => {
  const src = `let apply = Reflect.apply(a2(a7[0]).requireNativeModule, r0, ["ExpoLocalization"]);\nlet t = Reflect.apply(r1.TurboModuleRegistry.getEnforcing, r2, ["RNTurbo"]);\nlet o = Reflect.apply(r3.requireOptionalNativeModule, r0, ["ExpoMaybe"]);`;
  const ev = bundleEvidence(src);
  assert.ok(ev.required.has("ExpoLocalization"), [...ev.required].join(","));
  assert.ok(ev.required.has("RNTurbo"));
  assert.ok(!ev.required.has("ExpoMaybe"), "an optional lookup is not required");
  // A non-lookup method applied with a string stays out.
  assert.ok(!bundleEvidence(`Reflect.apply(r1.requireNothing, r0, ["Foo"]);`).required.has("Foo"));
});
