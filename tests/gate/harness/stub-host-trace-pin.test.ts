// Landing plan boothost, pin (c) (critique F8: required before BH3): what the
// stub host makes a bundle SEE, per host-fact kind, under the Hermes VM. The
// single-injection-site step (BH3) moves prelude bytes (pin (a)) but must keep
// these traces byte-identical. One probe bundle reads every fact kind the
// prelude serves from the plan (module presence + constants, sync / promise
// device answers, startup JSI globals and values, the installTurboModule /
// Expo installModules / Nitro install / generic install() installers, on
// bridge and JSI stubs) and reports what it saw in its final throw; the trace
// hash pins everything else (records, order, hostset values).
// Skipped without a Hermes VM (a skip is not evidence: run it on a VM host).
// Regenerate (orchestrator's call, golden policy): HBC2JS_UPDATE_STUBHOST=1.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { bootTrace, type BootTraceOptions } from "../../../src/harness/boot-equiv.ts";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import { planHost } from "../../../src/harness/boot-host/index.ts";
import type { NativeOverride } from "../../../src/harness/native-manifest.ts";

const FILE = new URL("../../golden/stubhost/trace-pins.json", import.meta.url);
const UPDATE = process.env.HBC2JS_UPDATE_STUBHOST === "1";
const sha = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

// Evidence lines (dead code) give the closed plan a startup JSI global
// (__reanimatedModuleProxy, no installer call spelled in the text), a startup
// value (_REANIMATED_VERSION_CPP) and an install-global (__QuickSQLiteProxy).
const PROBE = `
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

const OVERRIDE: NativeOverride = { present: { NitroModules: true, ExpoModulesCore: true, ReanimatedModule: true, WorkletsTurboModule: true, MMKVStorage: true, RNQuickSQLite: true, RNDeviceInfo: true, RNLocalize: true, IntentAndroid: true, NitroModulesX: true } };

function vmOrSkip(t: TestContext): boolean {
  if (findAllHermesVms().length === 0) { t.skip("no Hermes VM"); return false; }
  return true;
}

test("stub-host trace pin (c): each host-fact kind boots to the same trace, open host and planned host, B1 and B2", (t) => {
  if (!vmOrSkip(t)) return;
  const plan = planHost(PROBE, OVERRIDE);
  const cases: Record<string, BootTraceOptions> = {
    "open,B1": { seed: 0 },
    "planned,B1": { seed: 0, host: plan },
    "planned,B2": { seed: 7, host: plan, run: { horizonMs: 1000 } },
  };
  const out: Record<string, unknown> = {};
  for (const [k, opts] of Object.entries(cases)) {
    const r = bootTrace(PROBE, opts);
    assert.equal(r.ran, true, `${k}: ${r.why}`);
    out[k] = { trace: sha(JSON.stringify(r.trace)), reachedEnd: r.reachedEnd, seen: (r.bootError?.message ?? "").split("\n") };
  }
  if (UPDATE) { writeFileSync(FILE, JSON.stringify(out, null, 1) + "\n"); return; }
  const expected = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, unknown>;
  for (const k of new Set([...Object.keys(expected), ...Object.keys(out)])) assert.deepEqual(out[k], expected[k], `stub-host trace pin (c): ${k} moved`);
});
