// The stub-host probe bundle shared by pin (c) (stub-host-trace-pin.test.ts,
// Hermes) and its Node-vm twin (node-vm-engine.test.ts): one `see` line per
// host-fact kind, thrown at the end so the boot error carries them all.
import type { NativeOverride } from "../../src/harness/native-manifest.ts";

export const PROBE = `
var obs = [];
function see(k, f) {
  var v;
  try { v = f(); } catch (e) { obs.push(k + "=throw:" + (e && e.message)); return; }
  obs.push(k + "=" + (v === null ? "null" : typeof v === "object" || typeof v === "function" ? typeof v + ":" + String(v) : typeof v + ":" + v));
}
if (globalThis.__hbcNeverTrue) { r0 = r1.install(); r6 = r5.g.__QuickSQLiteProxy; p = global.__reanimatedModuleProxy; if (g._REANIMATED_VERSION_CPP !== v) throw e; e.jsVersion = "3.3.0"; }
var P = globalThis.nativeModuleProxy, T = globalThis.__turboModuleProxy;
see("startup.jsi", function () { return globalThis.__reanimatedModuleProxy; });
see("startup.jsi.call", function () { return globalThis.__reanimatedModuleProxy && globalThis.__reanimatedModuleProxy(); });
see("startup.value", function () { return globalThis._REANIMATED_VERSION_CPP; });
see("module.core", function () { return P.PlatformConstants && P.PlatformConstants.Version; });
see("module.third", function () { return P.RNDeviceInfo && P.RNDeviceInfo.appVersion; });
see("module.absent", function () { return P.NoSuchPinModule; });
see("module.screaming", function () { return P.RNDeviceInfo && P.RNDeviceInfo.NOT_A_CONSTANT; });
see("sync", function () { return JSON.stringify(P.RNLocalize && P.RNLocalize.getLocales()); });
see("promise", function () { return P.IntentAndroid && P.IntentAndroid.getInitialURL(); });
see("turbo.bridge", function () { var r = P.ReanimatedModule["installTurbo" + "Module"](); return typeof r + "/" + String(globalThis.__reanimatedModuleProxy); });
see("turbo.turbo", function () { var r = T("WorkletsTurboModule")["installTurbo" + "Module"](); return typeof r + "/" + String(globalThis.__workletsModuleProxy); });
see("turbo.nodot", function () { return String(globalThis.__plainModuleProxy); });
see("expo.before", function () { return typeof globalThis.expo; });
see("expo", function () { var r = T("ExpoModulesCore").installModules(); return typeof r + "/" + typeof globalThis.expo + "/" + String(globalThis.expo && globalThis.expo.someJsi); });
see("nitro", function () { var r = T("NitroModules").install(); return typeof r + "/" + String(globalThis.NitroModulesProxy); });
see("install.bridge", function () { return P.MMKVStorage.install(); });
see("install.globals", function () { var f = globalThis.__QuickSQLiteProxy; return typeof f + "/" + String(f) + "/" + (f && typeof f()); });
see("install.turbo", function () { return T("RNQuickSQLite").install(); });
see("install.jsi", function () { return globalThis.expo.someJsi.install(); });
see("install.nitroLike", function () { return P.NitroModulesX.install(); });
throw new Error(obs.join("\\n"));
`;

export const OVERRIDE: NativeOverride = { present: { NitroModules: true, ExpoModulesCore: true, ReanimatedModule: true, WorkletsTurboModule: true, MMKVStorage: true, RNQuickSQLite: true, RNDeviceInfo: true, RNLocalize: true, IntentAndroid: true, NitroModulesX: true } };
