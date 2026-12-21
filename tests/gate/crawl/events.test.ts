// Crawler plan T18 (spec-ui-crawler §4, §5.1, AT-4..AT-7, AT-27): crawl-mode event injection and the
// settle loop. An episode (`plan.crawl.episode`, read in the VM as `__hbcCrawl` from the one
// `__hbcHost` JSON) replays prefix actions, then picks up to `chain` more in-VM; each action is
// delivered through the path the bundle installed (Fabric: the captured registerEventHandler
// dispatcher; bridgeless: the RN$registerCallableModule table; bridge: __fbBatchedBridge), framed by
// `crawl.event {i,t}` / `crawl.settled {i,t}` with `crawl.target {i,status}`, and drained to
// now + settleMs on the virtual clock. Driven through the Node-vm engine plus one Hermes pin. The
// expected op stream comes from an independent Node harness running the fixture's own scripted
// driver (no prelude) against a T04 model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import vm from "node:vm";
import type { TestContext } from "node:test";
import { bootTrace, bootWith } from "../../../src/harness/boot-equiv.ts";
import type { BootTraceResult } from "../../../src/harness/boot-equiv.ts";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import type { HermesVm } from "../../../src/harness/hermes-vm.ts";
import { installGlobalEvidence, RN_CORE_PRESENT } from "../../../src/harness/native-manifest.ts";
import { crawlFragments, hostPrelude, planFromManifest } from "../../../src/harness/boot-host/index.ts";
import type { CrawlAction, CrawlEpisode, HostPlan } from "../../../src/harness/boot-host/index.ts";
import { uiOpRecords } from "../../../src/harness/boot-host/project.ts";
import { loadShared } from "../../../src/crawl/shared/load.ts";
import type { TreeApi, NormOp, Arch } from "../../../src/crawl/shared/tree.js";
import { normaliseTrace } from "../../../src/crawl/normalise.ts";
import type { CrawlRecord } from "../../../src/crawl/normalise.ts";
import { nodeVmEngine } from "../../support/node-vm-engine.ts";
import { crawlFixtureSource } from "../../support/crawl-fixtures.ts";
import { requireOracles } from "../../support/tiers.ts";

const T = loadShared<TreeApi>("tree");
const ARCHES = ["paper", "fabric"] as const;
const SETTLE = 2000;
const HORIZON = 1000;
type Rec = { k: string; [key: string]: unknown };

function plan(src: string, episode: CrawlEpisode): HostPlan {
  const natives = { schema: "boot-native/1" as const, present: { ...RN_CORE_PRESENT, RNCAsyncStorage: {}, MMKV: {} }, installGlobals: installGlobalEvidence(src) };
  return { ...planFromManifest(natives), crawl: { episode } };
}

function run(src: string, episode: CrawlEpisode, hermes?: HermesVm): BootTraceResult {
  const opts = { seed: 0, firstNative: 100000, host: plan(src, episode), run: { horizonMs: HORIZON } };
  const r = hermes === undefined ? bootWith(nodeVmEngine(), src, opts) : bootTrace(src, { ...opts, vm: hermes.path });
  if (hermes !== undefined) assert.equal(r.vm?.path, hermes.path);
  assert.equal(r.ran, true, r.why ?? "");
  assert.equal(r.bootError, null, JSON.stringify(r.bootError));
  assert.deepEqual(r.trace.records.filter((x) => x.k === "err"), [], "no errors");
  return r;
}

const recs = (r: BootTraceResult): Rec[] => r.trace.records as unknown as Rec[];
const crawlRecs = (r: BootTraceResult, k?: string): Rec[] => recs(r).filter((x) => (k === undefined ? x.k.startsWith("crawl.") : x.k === k));
const runEnd = (r: BootTraceResult): unknown => recs(r).filter((x) => x.k === "call" && x["fn"] === "__hbcRunEnd").map((x) => (x["args"] as unknown[])[1])[0];
/** The trace's non-ui records as T07's normaliser reads them (calls become `native`): segments + targets. */
function asCrawlRecords(r: BootTraceResult): CrawlRecord[] {
  return recs(r).filter((x) => !(x.k === "call" && String(x["fn"]).startsWith("ui."))).map((x): CrawlRecord =>
    (x.k === "call" ? { k: "native", fn: String(x["fn"]), args: (x["args"] ?? []) as never[] } : x as CrawlRecord));
}
/** The ui.op stream cut at each crawl.event (segment 0 = boot + run). */
function uiSegments(r: BootTraceResult): NormOp[][] {
  const out: NormOp[][] = [[]];
  for (const x of recs(r)) {
    if (x.k === "crawl.event") out.push([]);
    else if (x.k === "call" && x["fn"] === "ui.op") out[out.length - 1]!.push((x["args"] as NormOp[])[0]!);
  }
  return out;
}
const sel = (testID: string, kind: string): NonNullable<CrawlAction["sel"]> => ({ path: [], testID, kind });
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Independent oracle: the fixture's own __MINI_DRIVE run in a bare context feeding a T04 model. */
function expectedOps(name: string, arch: Arch, drive: string[]): NormOp[] {
  const src = crawlFixtureSource(name, arch, undefined, drive);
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

const TWO: CrawlAction[] = [{ kind: "type", sel: sel("input", "input") }, { kind: "tap", sel: sel("next", "tap") }];

for (const arch of ARCHES) {
  test(`T18 ${arch}: two-screen type + tap: crawl.* records, segments, op stream (AT-4/5/6)`, () => {
    const src = crawlFixtureSource("two-screen", arch, undefined, []);
    const r = run(src, { actions: TWO, settleMs: SETTLE });
    const t1 = HORIZON + SETTLE;
    assert.deepEqual(crawlRecs(r).filter((x) => x.k !== "crawl.state" && x.k !== "crawl.action"), [
      { k: "crawl.path", eventPath: arch === "paper" ? "bridge" : "fabric", bridgeless: arch === "fabric" },
      { k: "crawl.event", i: 0, t: HORIZON },
      { k: "crawl.target", i: 0, status: "ok" },
      { k: "crawl.settled", i: 0, t: t1 },
      { k: "crawl.event", i: 1, t: t1 },
      { k: "crawl.target", i: 1, status: "ok" },
      { k: "crawl.settled", i: 1, t: t1 + 50 + SETTLE },
    ]);
    assert.deepEqual(crawlRecs(r, "crawl.action"), [
      { k: "crawl.action", i: 0, kind: "type", sel: sel("input", "input"), text: "hbc2js test" },
      { k: "crawl.action", i: 1, kind: "tap", sel: sel("next", "tap") },
    ]);
    assert.equal(runEnd(r), "drained");
    // The ui.op stream equals the fixture's own driver doing the same two steps.
    assert.deepEqual(uiOpRecords(r.trace), expectedOps("two-screen", arch, ["type:input:hbc2js test", "press:next"]));
    const n = normaliseTrace(asCrawlRecords(r), arch);
    assert.equal(n.segments.length, 3);
    const ui = uiSegments(r);
    assert.equal(ui.length, 3);
    const s1 = JSON.stringify(ui[1]), s2 = JSON.stringify(ui[2]);
    assert.ok(s1.includes(JSON.stringify("hbc2js test")), "AT-6: the echo carries the typed text");
    assert.equal(sha("hbc2js test"), sha(JSON.parse(JSON.stringify("hbc2js test"))));
    assert.ok(s2.includes("Details") && !s1.includes("Details"), "AT-4/5: screen 2 appears in the tap's segment");
    assert.ok(ui[2]!.some((o) => o.op === (arch === "paper" ? "setChildren" : "completeRoot")), "a root commit in the tap's segment");
    assert.deepEqual(n.segments[1]!.target, [{ i: 0, status: "ok" }]);
    // Paper Pressability-ordering decision: the S-fixtures' responders never measure, so a tap is
    // complete without any measure callback (synchronous answers stay; see docs/specs/31 T18).
    assert.equal(recs(r).filter((x) => x.k === "call" && x["fn"] === "ui.measure").length, 0);
  });

  test(`T18 ${arch}: tap then back returns to the initial state hash (AT-7)`, () => {
    const src = crawlFixtureSource("two-screen", arch, undefined, []);
    const r = run(src, { actions: [{ kind: "tap", sel: sel("next", "tap") }, { kind: "back" }], settleMs: SETTLE });
    const st = crawlRecs(r, "crawl.state");
    assert.deepEqual(st.map((x) => x["i"]), [-1, 0, 1]);
    assert.notEqual(st[1]!["hash"], st[0]!["hash"]);
    assert.equal(st[2]!["hash"], st[0]!["hash"]);
    assert.equal(typeof st[0]!["hash"], "string");
    assert.deepEqual(crawlRecs(r, "crawl.target"), [{ k: "crawl.target", i: 0, status: "ok" }, { k: "crawl.target", i: 1, status: "ok" }]);
    const back = crawlRecs(r, "crawl.event")[1]!["t"] as number;
    assert.deepEqual(crawlRecs(r, "crawl.settled")[1], { k: "crawl.settled", i: 1, t: back + SETTLE });
  });

  test(`T18 ${arch}: auth-gate form: typed values from text-values reach the sign-in request`, () => {
    const src = crawlFixtureSource("auth-gate", arch, undefined, []);
    const r = run(src, { actions: [{ kind: "type", sel: sel("email", "input") }, { kind: "type", sel: sel("password", "input") }, { kind: "tap", sel: sel("submit", "tap") }] });
    assert.deepEqual(crawlRecs(r, "crawl.action").map((x) => x["text"]), ["hbc2js test", "Hbc2js-Pass-1", undefined]);
    const ev = recs(r).findIndex((x) => x.k === "crawl.event" && x["i"] === 2);
    const req = recs(r).findIndex((x) => x.k === "call" && String(x["fn"]).endsWith("sendRequest"));
    assert.ok(ev > 0 && req > ev, "the POST follows the tap's crawl.event");
    const typed = JSON.stringify(uiSegments(r)[2]);
    assert.ok(typed.includes("Hbc2js-Pass-1") && typed.includes("hbc2js test"), "both fields hold the typed values before the tap");
    assert.deepEqual(uiOpRecords(r.trace), expectedOps("auth-gate", arch, ["type:email:hbc2js test", "type:password:Hbc2js-Pass-1", "press:submit"]));
  });

  test(`T18 ${arch}: an unresolved target is recorded and ends the episode`, () => {
    const src = crawlFixtureSource("two-screen", arch, undefined, []);
    const r = run(src, { actions: [{ kind: "tap", sel: sel("nope", "tap") }, { kind: "tap", sel: sel("next", "tap") }] });
    assert.deepEqual(crawlRecs(r).filter((x) => x.k !== "crawl.state" && x.k !== "crawl.path" && x.k !== "crawl.action"), [
      { k: "crawl.event", i: 0, t: HORIZON },
      { k: "crawl.target", i: 0, status: "unresolved" },
    ]);
    assert.equal(runEnd(r), "target-unresolved");
    assert.equal(recs(r).some((x) => x.k === "call" && x["fn"] === "ui.op" && JSON.stringify(x).includes("Details")), false);
  });
}

test("T18 fabric: in-VM chain picks untried candidates in a seeded order, deterministically", () => {
  const src = crawlFixtureSource("two-screen", "fabric", undefined, []);
  const ep = (seed: number): CrawlEpisode => ({ actions: [], chain: 4, seed, settleMs: 100 });
  const a = run(src, ep(7)), b = run(src, ep(7));
  assert.deepEqual(crawlRecs(a), crawlRecs(b), "same seed, same episode");
  const acts = crawlRecs(a, "crawl.action"), states = crawlRecs(a, "crawl.state");
  assert.equal(acts.length, 4);
  assert.ok(crawlRecs(a, "crawl.target").every((x) => x["status"] === "ok"));
  const pairs = acts.map((x, k) => `${String(states[k]!["hash"])}|${JSON.stringify(x["sel"] ?? "back")}`);
  assert.equal(new Set(pairs).size, 4, "never repeats a (state, action) pair while untried ones remain");
  for (const x of acts) assert.ok(["tap", "type", "back"].includes(String(x["kind"])));
  const firsts = new Set([1, 2, 3, 4, 5, 6].map((s) => JSON.stringify(crawlRecs(run(src, ep(s)), "crawl.action")[0])));
  assert.ok(firsts.size > 1, "the seed changes the order");
});

test("T18: prefix actions run before the chain; chain 0 picks nothing", () => {
  const src = crawlFixtureSource("two-screen", "paper", undefined, []);
  const r = run(src, { actions: [{ kind: "tap", sel: sel("next", "tap") }], chain: 1, seed: 7 });
  const acts = crawlRecs(r, "crawl.action");
  assert.equal(acts.length, 2);
  assert.deepEqual(acts[0], { k: "crawl.action", i: 0, kind: "tap", sel: sel("next", "tap") });
  assert.equal(acts[1]!["i"], 1);
  assert.equal(crawlRecs(run(src, { actions: [], chain: 0 }), "crawl.action").length, 0);
});

test("T18: the events fragment is fixed text, only under plan.crawl (AT-27)", () => {
  const p = planFromManifest(null);
  assert.equal(hostPrelude(p).includes("__hbcCrawlSelector"), false);
  const f = crawlFragments();
  for (const g of ["__hbcCrawlSelector", "__hbcCrawlCandidates", "__hbcCrawlStateHash", "__hbcCrawlTextValues", "crawl.settled", "topMomentumScrollEnd", "long-press", "action-unknown"]) assert.ok(f.includes(g), g);
  assert.equal(f.includes("${"), false);
});

function pinVm(t: TestContext): HermesVm | null {
  const v = findAllHermesVms().find((x) => x.hbcVersion === 96) ?? findAllHermesVms().find((x) => x.hbcVersion === 99);
  if (v !== undefined) return v;
  if (requireOracles()) throw new Error("no Hermes v96/v99 VM");
  t.skip("no Hermes v96/v99 VM");
  return null;
}

test("T18 Hermes pin: two-screen type + tap + back (both archs) on v96 gives the Node-vm crawl records and ops", (t) => {
  const v = pinVm(t);
  if (v === null) return;
  for (const arch of ARCHES) {
    const src = crawlFixtureSource("two-screen", arch, undefined, []);
    const ep: CrawlEpisode = { actions: [...TWO, { kind: "back" }], chain: 1, seed: 7, settleMs: SETTLE };
    const h = run(src, ep, v), n = run(src, ep);
    assert.deepEqual(crawlRecs(h), crawlRecs(n), arch);
    assert.deepEqual(uiOpRecords(h.trace), uiOpRecords(n.trace), arch);
  }
});

// Mutation-check additions (T18).
test("T18: settleMs defaults to 2000 virtual ms; an action's text overrides text-values", () => {
  const src = crawlFixtureSource("two-screen", "paper", undefined, []);
  const r = run(src, { actions: [{ kind: "type", sel: sel("input", "input"), text: "abc" }] });
  assert.deepEqual(crawlRecs(r, "crawl.settled"), [{ k: "crawl.settled", i: 0, t: HORIZON + 2000 }]);
  assert.equal(crawlRecs(r, "crawl.action")[0]!["text"], "abc");
  assert.ok(JSON.stringify(uiSegments(r)[1]).includes(JSON.stringify("abc")));
});

test("T18 paper: tap payloads: touch start then end 50 virtual ms later, at the layout box centre", () => {
  const probe = `
var __n = 0, __B = globalThis.__fbBatchedBridge, __o = __B.callFunctionReturnFlushedQueue;
__B.callFunctionReturnFlushedQueue = function (m, f, a) {
  if (m === "RCTEventEmitter") nativeModuleProxy.UIManager.createView(9001 + 2 * __n++, "EV " + a[0] + " " + nativePerformanceNow() + " " + JSON.stringify(a[1]), 1, {});
  return __o.call(this, m, f, a);
};`;
  const src = crawlFixtureSource("two-screen", "paper", undefined, []) + probe;
  const r = run(src, { actions: [{ kind: "tap", sel: sel("next", "tap") }] });
  const evs = uiOpRecords(r.trace).map((o) => String(o["viewName"] ?? "")).filter((v) => v.startsWith("EV "));
  assert.equal(evs.length, 2, JSON.stringify(uiOpRecords(r.trace).slice(-3)));
  assert.ok(evs[0]!.includes(`EV topTouchStart ${HORIZON} `) && evs[1]!.includes(`EV topTouchEnd ${HORIZON + 50} `), evs.join("\n"));
  assert.ok(evs[0]!.includes('"pageX":180') && evs[0]!.includes('"locationX":180') && evs[0]!.includes('"locationY":24'), evs[0]);
});

test("T18 fabric: chain: seeded argmin order, back offered, kinds match selectors, prefix pairs count as tried", () => {
  const src = crawlFixtureSource("two-screen", "fabric", undefined, []);
  const first = new Map<number, Rec>();
  let h0 = "";
  for (const s of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const r = run(src, { actions: [], chain: 1, seed: s, settleMs: 100 });
    first.set(s, crawlRecs(r, "crawl.action")[0]!);
    h0 = String(crawlRecs(r, "crawl.state")[0]!["hash"]);
  }
  const keys = new Map<string, Rec>();
  for (const a of first.values()) keys.set(JSON.stringify(a["sel"] ?? "back"), a);
  assert.equal(keys.size, 3, "home offers type input, tap next and back");
  assert.ok([...keys.values()].some((a) => a["kind"] === "back"));
  for (const a of keys.values()) if (a["kind"] !== "back") assert.equal((a["sel"] as { kind: string }).kind, a["kind"] === "type" ? "input" : "tap");
  for (const [s, a] of first) {
    const best = [...keys.keys()].sort((x, y) => (sha(`${s}|${h0}|${x}`) < sha(`${s}|${h0}|${y}`) ? -1 : 1))[0];
    assert.equal(JSON.stringify(a["sel"] ?? "back"), best, `seed ${s}`);
  }
  for (const s of [1, 2, 3, 4, 5, 6]) {
    const r = run(src, { actions: [{ kind: "back" }], chain: 2, seed: s, settleMs: 100 });
    const acts = crawlRecs(r, "crawl.action"), st = crawlRecs(r, "crawl.state");
    const pairs = acts.map((x, k) => `${String(st[k]!["hash"])}|${JSON.stringify(x["sel"] ?? "back")}`);
    assert.equal(new Set(pairs).size, 3, `seed ${s}: ${pairs.join(" ")}`);
  }
});

// ---- T19: long press, toggle, scroll-to-end (controls fixture), Paper bridge + Fabric. ----
const CTRL: CrawlAction[] = [
  { kind: "toggle", sel: sel("agree", "toggle") },
  { kind: "long-press", sel: sel("hold", "long-press") },
  { kind: "scroll-to-end", sel: sel("list", "scroll") },
];
const CTRL_DRIVE = ["toggle:agree", "longpress:hold", "scrollend:list"];
const sends = (r: BootTraceResult): number[] =>
  recs(r).map((x, k) => (x.k === "call" && String(x["fn"]).endsWith("sendRequest") ? k : -1)).filter((k) => k >= 0);
const evAt = (r: BootTraceResult, i: number): number => recs(r).findIndex((x) => x.k === "crawl.event" && x["i"] === i);

for (const arch of ARCHES) {
  test(`T19 ${arch}: controls toggle, long press, scroll-to-end: records, timing, ops, onEndReached`, () => {
    const src = crawlFixtureSource("controls", arch, undefined, []);
    const r = run(src, { actions: CTRL, settleMs: SETTLE });
    const t1 = HORIZON + SETTLE, t2 = t1 + 600 + SETTLE;
    assert.deepEqual(crawlRecs(r).filter((x) => x.k !== "crawl.state" && x.k !== "crawl.action" && x.k !== "crawl.path"), [
      { k: "crawl.event", i: 0, t: HORIZON }, { k: "crawl.target", i: 0, status: "ok" }, { k: "crawl.settled", i: 0, t: t1 },
      { k: "crawl.event", i: 1, t: t1 }, { k: "crawl.target", i: 1, status: "ok" }, { k: "crawl.settled", i: 1, t: t2 },
      { k: "crawl.event", i: 2, t: t2 }, { k: "crawl.target", i: 2, status: "ok" }, { k: "crawl.settled", i: 2, t: t2 + SETTLE },
    ]);
    assert.deepEqual(crawlRecs(r, "crawl.action").map((x) => x["kind"]), ["toggle", "long-press", "scroll-to-end"]);
    assert.equal(runEnd(r), "drained");
    assert.deepEqual(uiOpRecords(r.trace), expectedOps("controls", arch, CTRL_DRIVE));
    const ui = uiSegments(r).map((s) => JSON.stringify(s));
    assert.ok(ui[1]!.includes('"on"') && !ui[0]!.includes('"on"'), "the toggle turns the switch on");
    assert.ok(ui[2]!.includes('"long"') && !ui[2]!.includes('"pressed"'), "the long press fires onLongPress, not onPress");
    const s = sends(r);
    assert.equal(s.length, 1, "scroll-to-end fires onEndReached once");
    assert.ok(s[0]! > evAt(r, 2), "the page-2 request follows the scroll's crawl.event");
  });

  test(`T19 ${arch}: controls mutants each differ from the base crawl in one observable`, () => {
    const go = (m?: string): BootTraceResult => run(crawlFixtureSource("controls", arch, m, []), { actions: CTRL, settleMs: SETTLE });
    const base = go(), seg = (r: BootTraceResult): string[] => uiSegments(r).map((s) => JSON.stringify(s));
    const noEnd = go("no-end-reached");
    assert.equal(sends(noEnd).length, 0);
    assert.deepEqual(uiOpRecords(noEnd.trace), uiOpRecords(base.trace));
    const noLong = go("no-long-press");
    assert.ok(seg(noLong)[2]!.includes('"pressed"') && !seg(noLong)[2]!.includes('"long"'));
    assert.equal(sends(noLong).length, 1);
    assert.equal(seg(noLong)[1], seg(base)[1]);
    const stuck = go("stuck-switch");
    assert.ok(!seg(stuck).join("").includes('"on"'));
    assert.equal(sends(stuck).length, 1);
    assert.ok(seg(stuck)[2]!.includes('"long"'));
  });
}

test("T19 paper: bridge payloads for long press, toggle and scroll-to-end", () => {
  const probe = `
var __n = 0, __B = globalThis.__fbBatchedBridge, __o = __B.callFunctionReturnFlushedQueue;
__B.callFunctionReturnFlushedQueue = function (m, f, a) {
  if (m === "RCTEventEmitter") nativeModuleProxy.UIManager.createView(9001 + 2 * __n++, "EV " + f + " " + nativePerformanceNow() + " " + JSON.stringify(a), 1, {});
  return __o.call(this, m, f, a);
};`;
  const src = crawlFixtureSource("controls", "paper", undefined, []) + probe;
  const r = run(src, { actions: CTRL, settleMs: SETTLE });
  const evs = uiOpRecords(r.trace).map((o) => String(o["viewName"] ?? "")).filter((v) => v.startsWith("EV "));
  const t1 = HORIZON + SETTLE, t2 = t1 + 600 + SETTLE;
  assert.equal(evs.length, 5, evs.join("\n"));
  assert.match(evs[0]!, new RegExp(`^EV receiveEvent ${HORIZON} \\[\\d+,"topChange",\\{"target":\\d+,"value":true\\}\\]$`));
  assert.ok(evs[1]!.startsWith(`EV receiveTouches ${t1} ["topTouchStart"`), evs[1]);
  assert.ok(evs[2]!.startsWith(`EV receiveTouches ${t1 + 600} ["topTouchEnd"`), evs[2]);
  const end = '"contentOffset":{"x":0,"y":480},"contentSize":{"width":360,"height":528},"layoutMeasurement":{"width":360,"height":48}';
  assert.match(evs[3]!, new RegExp(`^EV receiveEvent ${t2} \\[\\d+,"topScroll",\\{"target":\\d+,${end.replace(/[{}]/g, "\\$&")}\\}\\]$`));
  assert.match(evs[4]!, new RegExp(`^EV receiveEvent ${t2} \\[\\d+,"topMomentumScrollEnd",\\{"target":\\d+,${end.replace(/[{}]/g, "\\$&")}\\}\\]$`));
});

test("T19: chain offers toggle and scroll-to-end on both archs, long press only from fiber props (Fabric)", () => {
  for (const arch of ARCHES) {
    const src = crawlFixtureSource("controls", arch, undefined, []);
    const kinds = new Map<string, Rec>();
    for (let s = 1; s <= 24; s++) {
      const a = crawlRecs(run(src, { actions: [], chain: 1, seed: s, settleMs: 100 }), "crawl.action")[0]!;
      kinds.set(String(a["kind"]), a);
    }
    const want = arch === "fabric" ? ["back", "long-press", "scroll-to-end", "tap", "toggle"] : ["back", "scroll-to-end", "tap", "toggle"];
    assert.deepEqual([...kinds.keys()].sort(), want, arch);
    const sk = (k: string): unknown => (kinds.get(k)!["sel"] as { kind: string; testID: string });
    assert.deepEqual(sk("toggle"), { path: (sk("toggle") as { path: unknown }).path, testID: "agree", kind: "toggle" });
    assert.equal((sk("scroll-to-end") as { testID: string }).testID, "list");
    if (arch === "fabric") assert.deepEqual([(sk("long-press") as { kind: string }).kind, (sk("tap") as { kind: string }).kind], ["long-press", "tap"]);
  }
});

test("T19: a toggle sends the opposite of the current value; an unknown action kind ends the run", () => {
  const src = crawlFixtureSource("controls", "fabric", undefined, []);
  const tg = { kind: "toggle", sel: sel("agree", "toggle") } as const;
  const r = run(src, { actions: [tg, tg], settleMs: 100 });
  const ui = uiSegments(r).map((s) => JSON.stringify(s));
  assert.ok(ui[1]!.includes('"on"') && ui[2]!.includes('"off"') && !ui[2]!.includes('"on"'), "on, then off again");
  const u = run(src, { actions: [{ kind: "swipe" } as unknown as CrawlAction], settleMs: 100 });
  assert.equal(runEnd(u), "action-unknown");
  assert.equal(crawlRecs(u, "crawl.event").length, 0);
});

test("T19 Hermes pin: controls toggle + long press + scroll-to-end + chain (both archs) on v96 gives the Node-vm records and ops", (t) => {
  const v = pinVm(t);
  if (v === null) return;
  for (const arch of ARCHES) {
    const src = crawlFixtureSource("controls", arch, undefined, []);
    const ep: CrawlEpisode = { actions: CTRL, chain: 2, seed: 7, settleMs: SETTLE };
    const h = run(src, ep, v), n = run(src, ep);
    assert.deepEqual(crawlRecs(h), crawlRecs(n), arch);
    assert.deepEqual(uiOpRecords(h.trace), uiOpRecords(n.trace), arch);
    assert.equal(sends(h).length, sends(n).length, arch);
    assert.ok(sends(h).length >= 1, arch);
  }
});

// Mutation-check additions (T19).
test("T19 fabric: long press is offered for tap candidates only (an input with onLongPress gets type)", () => {
  const mini = crawlFixtureSource("two-screen", "fabric", undefined, []).split("\n// two-screen")[0]!;
  const app = `
__d(function (g, r, i, a, module) {
  var M = r(0), h = M.h;
  function App() { return h("View", {}, h("TextInput", { testID: "field", value: "", onChangeText: function () {}, onLongPress: function () {} })); }
  M.AppRegistry.registerComponent("LongInput", function () { return App; });
}, 1, [0]);
__r(1);`;
  assert.ok(mini.includes("registerCallableModule") && !mini.includes("registerComponent(\"TwoScreen\""), "mini-rn + arch only");
  const kinds = new Set<string>();
  for (let s = 1; s <= 12; s++) kinds.add(String(crawlRecs(run(mini + app, { actions: [], chain: 1, seed: s, settleMs: 100 }), "crawl.action")[0]!["kind"]));
  assert.deepEqual([...kinds].sort(), ["back", "type"]);
});
