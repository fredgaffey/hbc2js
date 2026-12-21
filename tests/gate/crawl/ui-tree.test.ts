// Crawler plan T17: the crawl-mode host keeps a node table (shared/tree.js) and records every
// UIManager / nativeFabricUIManager op as a `ui.op` record in T04's normal form; `measure*` get the
// fixed boxes of shared/layout.js; Paper view configs come from the plan. Driven through the Node-vm
// engine (host logic) plus one Hermes pin. The expected op stream comes from an independent Node
// harness: the same fixture source run against a T04 model directly, with a virtual-clock timer queue.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import type { TestContext } from "node:test";
import { bootTrace, bootWith } from "../../../src/harness/boot-equiv.ts";
import type { BootTraceResult } from "../../../src/harness/boot-equiv.ts";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import type { HermesVm } from "../../../src/harness/hermes-vm.ts";
import { installGlobalEvidence, RN_CORE_PRESENT } from "../../../src/harness/native-manifest.ts";
import { crawlFragments, hostPrelude, planFromManifest } from "../../../src/harness/boot-host/index.ts";
import type { HostPlan } from "../../../src/harness/boot-host/index.ts";
import { project, uiOpRecords } from "../../../src/harness/boot-host/project.ts";
import { loadShared } from "../../../src/crawl/shared/load.ts";
import type { TreeApi, NormOp, Arch } from "../../../src/crawl/shared/tree.js";
import type { CallRecord } from "../../../src/harness/trace.ts";
import { nodeVmEngine } from "../../support/node-vm-engine.ts";
import { crawlFixtureSource } from "../../support/crawl-fixtures.ts";
import { requireOracles } from "../../support/tiers.ts";

const T = loadShared<TreeApi>("tree");
const ARCHES = ["paper", "fabric"] as const;

function plans(src: string, crawl: boolean): HostPlan {
  const natives = { schema: "boot-native/1" as const, present: { ...RN_CORE_PRESENT, RNCAsyncStorage: {}, MMKV: {} }, installGlobals: installGlobalEvidence(src) };
  const p = planFromManifest(natives);
  return crawl ? { ...p, crawl: {} } : p;
}

function boot(src: string, crawl: boolean | HostPlan, engine = true, hermes?: HermesVm): BootTraceResult {
  const host = typeof crawl === "object" ? crawl : plans(src, crawl);
  const opts = { seed: 0, firstNative: 100000, host, run: { horizonMs: 1000 } };
  const r = engine ? bootWith(nodeVmEngine(), src, opts) : bootTrace(src, hermes === undefined ? opts : { ...opts, vm: hermes.path });
  if (hermes !== undefined) assert.equal(r.vm?.path, hermes.path);
  assert.equal(r.ran, true, r.why ?? "");
  assert.equal(r.bootError, null, JSON.stringify(r.bootError));
  assert.deepEqual(r.trace.records.filter((x) => x.k === "err"), [], "no errors");
  return r;
}

const calls = (r: BootTraceResult, fn: string): CallRecord[] => r.trace.records.filter((x): x is CallRecord => x.k === "call" && x.fn === fn);

/** The independent model: the fixture run in a bare Node context whose UIManager feeds a T04 model. */
function expectedOps(src: string, arch: Arch): NormOp[] {
  const model = T.createModel(arch);
  const ui = new Proxy({}, { get: (_t, p) => (...a: unknown[]) => model.apply(String(p), a) });
  const stub = new Proxy({}, { get: () => () => undefined });
  const q: { at: number; seq: number; f: () => void }[] = [];
  let now = 0, seq = 0;
  const ctx = vm.createContext({
    nativeModuleProxy: new Proxy({}, { get: (_t, p) => (p === "UIManager" ? ui : stub) }),
    nativeFabricUIManager: ui,
    setTimeout: (f: () => void, d?: number) => { q.push({ at: now + (Number(d) || 0), seq: ++seq, f }); return seq; },
  });
  vm.runInContext(src, ctx);
  vm.runInContext("RN$AppRegistry.runApplication('k', { rootTag: 1 })", ctx);
  while (q.length > 0) {
    q.sort((x, y) => x.at - y.at || x.seq - y.seq);
    const n = q.shift()!;
    now = n.at;
    n.f();
  }
  return model.ops;
}

for (const arch of ARCHES) {
  test(`T17 ${arch}: two-screen's VM ui.op stream equals T04's model of the same fixture`, () => {
    const src = crawlFixtureSource("two-screen", arch);
    const r = boot(src, true);
    const got = calls(r, "ui.op").map((c) => c.args[0]);
    assert.ok(got.length > 20, `ui.op records: ${got.length}`);
    assert.deepEqual(got, expectedOps(src, arch));
    assert.deepEqual(uiOpRecords(r.trace), got);
  });

  test(`T17 ${arch}: three-deep's ui.op stream equals T04's model`, () => {
    const src = crawlFixtureSource("three-deep", arch);
    assert.deepEqual(uiOpRecords(boot(src, true).trace), expectedOps(src, arch));
  });

  for (const name of ["two-screen", "three-deep", "net-list", "signed-in", "auth-gate"]) {
    test(`T17 ${arch}: ${name} in crawl mode has the B1/B2 projection and observation of plain mode, plus one ui.op per UI op`, () => {
      const src = crawlFixtureSource(name, arch);
      const plain = boot(src, false), crawl = boot(src, true);
      assert.deepEqual(calls(plain, "ui.op"), [], "no ui.op outside crawl mode");
      assert.deepEqual(project(crawl.trace).projection, project(plain.trace).projection);
      assert.deepEqual(project(crawl.trace).run, project(plain.trace).run);
      // T18: a bridgeless (Fabric) bundle also registers its callables through X1's crawl-only
      // RN$registerCallableModule, recorded as host.registerCallableModule.
      const nonUi = (r: BootTraceResult): unknown[] => r.trace.records.filter((x) => !(x.k === "call" && (x.fn === "ui.op" || x.fn === "ui.measure" || x.fn === "host.registerCallableModule")));
      assert.deepEqual(nonUi(crawl), nonUi(plain), "crawl mode adds ui.op (and callable registration) records and nothing else");
      assert.equal(calls(crawl, "host.registerCallableModule").length, arch === "fabric" ? 2 : 0);
      const ops = uiOpRecords(crawl.trace);
      const make = arch === "paper" ? "createView" : "createNode";
      assert.equal(ops.filter((o) => o.op === make).length, calls(plain, "ui.view").length);
      if (arch === "fabric") assert.equal(ops.filter((o) => o.op === "completeRoot").length, calls(plain, "ui.commit").length);
      if (arch === "fabric") assert.equal(ops.filter((o) => o.op === "registerEventHandler").length, 1);
    });
  }
}

test("T17: ui.op records are excluded from project() unless crawl is asked for", () => {
  const r = boot(crawlFixtureSource("two-screen", "paper"), true);
  assert.equal("uiOps" in project(r.trace), false);
  assert.deepEqual(project(r.trace, { crawl: true }).uiOps, uiOpRecords(r.trace));
});

// A tiny app on mini-rn: View(3) > [Text(5) > Raw(7), View(9)]; depth-first indexes 1..4 (root 0).
function measureApp(arch: Arch): string {
  const body = `
__d(function (g, r) {
  var M = r(0), h = M.h, seen = [];
  function App() { return h("View", {}, h("Text", {}, "a"), h("View", { testID: "b" })); }
  function want(what, got, exp) { if (JSON.stringify(got) !== JSON.stringify(exp)) throw new Error(what + " " + JSON.stringify(got)); }
  M.useMount(function () {
    var fab = g.__MINI_ARCH === "fabric", ui = fab ? g.nativeFabricUIManager : g.nativeModuleProxy.UIManager;
    function ref(tag) { return fab ? { __hbcNode: tag, tag: tag } : tag; }
    var n = 0;
    ui.measure(ref(5), function () { n++; want("measure", [].slice.call(arguments), [0, 96, 360, 48, 0, 96]); });
    ui.measureInWindow(ref(9), function () { n++; want("measureInWindow", [].slice.call(arguments), [0, 192, 360, 48]); });
    ui.measureLayout(ref(9), ref(3), function () { throw new Error("measureLayout failed"); }, function () { n++; want("measureLayout", [].slice.call(arguments), [0, 144, 360, 48]); });
    ui.measure(ref(99), function () { throw new Error("measure of an unknown node answered"); });
    var failed = 0;
    ui.measureLayout(ref(99), ref(3), function () { failed++; }, function () { throw new Error("measureLayout of an unknown node answered"); });
    if (!fab) ui.findSubviewIn(3, [10, 150], function () { n++; want("findSubviewIn", [].slice.call(arguments), [7, 0, 144, 360, 48]); });
    if (n !== (fab ? 3 : 4) || failed !== 1) throw new Error("callbacks " + n + " " + failed);
    if (!fab) ui.findSubviewIn(9, [10, 150], function () { throw new Error("findSubviewIn answered outside the subtree"); });
    g.nativeModuleProxy.RNCAsyncStorage.focus(3);
    ui.configureNextLayoutAnimation({}, function () {}, function () {});
    if (fab) {
      g.nativeModuleProxy.UIManager.measure(5, function () { throw new Error("Paper UIManager answered from the Fabric tree"); });
      // A second surface (root 11) committing tag 5 again: the later root's tree answers.
      var cs = ui.createChildSet(11);
      ui.appendChildToSet(cs, { __hbcNode: 5, tag: 5, viewName: "RCTText", props: {}, children: [], handle: null });
      ui.completeRoot(11, cs);
      ui.measure(ref(5), function () { want("measure on root 11", [].slice.call(arguments), [0, 48, 360, 48, 0, 48]); });
    } else {
      ui.updateView(5, "RCTText", { nativeID: "u" });
    }
    if (fab) {
      var rec = ui.createNode(41, "RCTView", 1, { a: 1 }, { memoizedProps: { onPress: App } });
      if (rec.props.a !== 1 || rec.handle.memoizedProps.onPress !== App || rec.viewName !== "RCTView" || rec.tag !== 41) throw new Error("node record");
      var c = ui.cloneNodeWithNewProps(rec, { b: 2 });
      if (c.props.a !== 1 || c.props.b !== 2 || c.handle !== rec.handle) throw new Error("clone record");
    } else {
      want("viewConfig", ui.getViewManagerConfig("RCTView").NativeProps, { testID: true, accessibilityRole: true });
      want("viewConfig default", ui.getViewManagerConfig("RCTText").NativeProps, {});
    }
  });
  M.AppRegistry.registerComponent("Measure", function () { return App; });
}, 1, [0]);
__r(1);`;
  return crawlFixtureSource("two-screen", arch).split("globalThis.__MINI_DRIVE")[0]! + body;
}

for (const arch of ARCHES) {
  test(`T17 ${arch}: measure boxes from shared/layout.js, node records with props + instanceHandle, plan view configs`, () => {
    const src = measureApp(arch);
    const host: HostPlan = { ...plans(src, false), crawl: { viewConfigs: { RCTView: { NativeProps: { testID: true, accessibilityRole: true }, bubblingEventTypes: {}, directEventTypes: {}, Commands: {}, Constants: {} } } } };
    const r = boot(src, host);
    const m = calls(r, "ui.measure").map((c) => c.args);
    assert.deepEqual(m.slice(0, 3), [[2, [0, 96, 360, 48, 0, 96]], [4, [0, 192, 360, 48]], [4, [0, 144, 360, 48]]]);
    const ops = uiOpRecords(r.trace).map((o) => o.op);
    assert.equal(ops.includes("focus"), false, "a non-UIManager module is not modeled");
    assert.equal(ops.includes("configureNextLayoutAnimation"), false, "ops outside the op table fall through to the stub");
    if (arch === "paper") assert.equal(ops.includes("updateView"), true);
    if (arch === "fabric") assert.deepEqual(m.at(-1), [2, [0, 48, 360, 48, 0, 48]]);
  });
}

test("T17: crawl fragments are added only when plan.crawl is set", () => {
  const p = planFromManifest(null);
  assert.equal(hostPrelude(p).includes("__hbcCrawlTree"), false);
  assert.equal(hostPrelude({ ...p, crawl: {} }).includes("__hbcCrawlTree"), true);
  assert.equal(hostPrelude({ ...p, crawl: {} }).endsWith(crawlFragments()), true);
  assert.equal(crawlFragments().includes("${"), false, "no template hole in the fragments (AT-27)");
});

function pinVm(t: TestContext): HermesVm | null {
  const v = findAllHermesVms().find((x) => x.hbcVersion === 96 || x.hbcVersion === 99);
  if (v !== undefined) return v;
  if (requireOracles()) throw new Error("no Hermes v96/v99 VM");
  t.skip("no Hermes v96/v99 VM");
  return null;
}

test("T17 Hermes pin: two-screen (both archs) on a v96/v99 VM gives the Node-vm ui.op stream", (t) => {
  const v = pinVm(t);
  if (v === null) return;
  for (const arch of ARCHES) {
    const src = crawlFixtureSource("two-screen", arch);
    assert.deepEqual(uiOpRecords(boot(src, true, false, v).trace), expectedOps(src, arch), arch);
  }
});
