// Landing plan boothost BH4: the projection moves into the host
// (src/harness/boot-host/project.ts). `projectBootTrace`, `observeRun` and the
// two throw scans exportBootProof used inline become `project()`; the
// native-entry allowlist is derived from what the prelude records instead of
// a hand-kept copy (boothost-A finding 4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { NATIVE_FNS, isNativeFn, nativeEntryPoints, project, throwScan } from "../../../src/harness/boot-host/project.ts";
import { projectBootTrace, observeRun } from "../../../src/harness/export-boot.ts";
import { bootTrace } from "../../../src/harness/boot-equiv.ts";
import { nodeVmEngine } from "../../support/node-vm-engine.ts";

const call = (fn: string, args: unknown[] = [], throws?: string): Record<string, unknown> => ({ k: "call", fn, args, ...(throws !== undefined ? { throws } : {}) });
const P = (ev: string, id: number, throws?: string): Record<string, unknown> => call("__HBC_BOOT_PROBE__", [ev, String(id)], throws);

test("NATIVE_FNS is derived from the prelude's gated literal entry points and equals the pre-BH4 literal", () => {
  assert.deepEqual([...NATIVE_FNS].sort(), ["__fbGenNativeModule", "__turboModuleProxy", "nativeCallSyncHook", "nativeLoggingHook", "nativeModuleProxy.get"]);
  assert.deepEqual([...nativeEntryPoints('if (nativeGate()) callRecord("a", []); callRecord("b", []); if (nativeGate()) callRecord(name + "()", []);')], ["a"]);
});

test("isNativeFn: the literal entry points and the turbo / bridge stub prefixes, nothing else", () => {
  for (const f of ["__turboModuleProxy", "nativeLoggingHook", "turboModule.X.y", "nativeModule.Y.z"]) assert.equal(isNativeFn(f), true, f);
  for (const f of ["__d", "__r", "setTimeout", "registerComponent", "ui.view", "expo.modules.X.y", "turboModuleX", "xnativeModule.Y"]) assert.equal(isNativeFn(f), false, f);
});

const TRACE = [
  call("nativeLoggingHook", ["1"]),
  P("enter", 1),
  call("turboModule.A.get", ['"x"']),
  P("enter", 2),
  call("nativeModule.B.m"),
  P("throw", 2, "TypeError: no"),
  call("__d", ["5"]),
  P("exit", 1),
  call("registerComponent", ['"App"']),
  call("turboModule.C.get"),
  P("enter", 3),
  call("__turboModuleProxy", ['"D"']),
  P("exit", 3),
];

test("project(): projection, firstNative window, mask, unmatched exits", () => {
  assert.deepEqual(project(TRACE).projection, ["enter 1", "native turboModule.A.get x", "enter 2", "native nativeModule.B.m", "throw 2", "exit 1", "registerComponent App", "enter 3", "native __turboModuleProxy D", "exit 3"]);
  assert.deepEqual(project(TRACE, { firstNative: 2 }).projection, ["enter 1", "native turboModule.A.get x", "enter 2", "native nativeModule.B.m", "throw 2", "exit 1", "registerComponent App", "enter 3", "exit 3"]);
  assert.deepEqual(project(TRACE, { mask: new Set([2]) }).projection, ["enter 1", "native turboModule.A.get x", "native nativeModule.B.m", "exit 1", "registerComponent App", "enter 3", "native __turboModuleProxy D", "exit 3"]);
  assert.deepEqual(project(TRACE, { mask: new Set([1, 2, 3]) }).projection, ["registerComponent App"]);
  assert.deepEqual(project([P("exit", 9), call("turboModule.Z.q")]).projection, []);
  // A throw unwinds every frame above the matching one.
  assert.deepEqual(project([P("enter", 1), P("enter", 2), P("throw", 1), call("turboModule.Z.q")]).projection, ["enter 1", "enter 2", "throw 1"]);
  // A masked outer frame still lets an unmasked inner frame track.
  assert.deepEqual(project([P("enter", 1), P("enter", 2), P("exit", 2), call("turboModule.Z.q")], { mask: new Set([1]) }).projection, ["enter 2", "exit 2"]);
  assert.deepEqual(project({ kind: "full", records: TRACE } as never).projection, project(TRACE).projection);
});

test("project(): run observation (B2) and the throw scans", () => {
  const recs = [call("AppRegistry.runApplication", ['"App"']), call("AppRegistry.runApplication", ['"Other"']), call("ui.view", ['"RCTView"']), call("ui.commit"), call("ui.commit"), { k: "err", phase: "run", name: "Error", message: "m" }, { k: "err", phase: "run", name: "E2", message: "n" }, { k: "err", phase: "boot", name: "B", message: "b" }, P("throw", 4), P("throw", 5, "RangeError: r")];
  const r = project(recs);
  assert.deepEqual(r.run, { runApplication: "App", views: ["RCTView"], commits: 2, fatal: "Error: m" });
  assert.deepEqual(r.run, observeRun(recs));
  assert.deepEqual(throwScan(recs), { first: { id: "4", message: "" }, firstWithMessage: "RangeError: r" });
  assert.deepEqual(throwScan(recs.slice(0, 9)), { first: { id: "4", message: "" }, firstWithMessage: null });
  assert.deepEqual(throwScan([]), { first: null, firstWithMessage: null });
  assert.deepEqual(r.throws, throwScan(recs));
});

test("projectBootTrace (export-boot shim) equals project().projection", () => {
  assert.deepEqual(projectBootTrace(TRACE, { firstNative: 2 }), project(TRACE, { firstNative: 2 }).projection);
});

test("project() over a real prelude run (Node-vm engine): a factory's native call is projected", () => {
  // The prelude's own factory probe (what its wrapped \`__d\` factories call).
  const src = `__HBC_BOOT_PROBE__("enter", 0); nativeModuleProxy.Foo.bar(1); __HBC_BOOT_PROBE__("exit", 0, {}); nativeModuleProxy.Baz.q();`;
  const t = bootTrace(src, { engine: nodeVmEngine() });
  assert.equal(t.reachedEnd, true, t.why ?? "");
  assert.deepEqual(project(t.trace).projection, ["enter 0", "native nativeModuleProxy.get Foo", "native nativeModule.Foo.bar", "exit 0"]);
});
