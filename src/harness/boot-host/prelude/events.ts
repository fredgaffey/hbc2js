// Crawler plan T18 (spec-ui-crawler §4, §5.1, §5.2): crawl-mode event
// injection and the settle loop. hostPrelude (boot-host/index.ts) appends this
// fragment after ui-tree.ts, only when `plan.crawl` is set. It embeds
// shared/sha256.js, state-hash.js, selector.js, candidates.js and
// text-values.js. The episode (`plan.crawl.episode`) reaches the VM only
// through the one `__hbcHost` JSON (AT-27), read here as `__hbcCrawl`; without
// one the fragment changes nothing (T17's crawl traces stay as they were).
//
// With an episode it takes over the B2 drain loop (`loop`, a hoisted function
// of the same prelude scope): the boot drains to the run horizon as before;
// then, each time the queue is drained up to the current horizon, the clock
// moves to that horizon (`crawl.settled {i,t}`), the state is hashed
// (`crawl.state {i,hash,content}`, i = -1 for the boot), and the next action
// is taken: the prefix first, then up to `chain` picked in-VM (the first
// untried (state, action) in an order seeded by sha256(seed|state|action)).
// An action is `crawl.event {i,t}`, `crawl.action {i,kind,sel,text?}`, the
// target resolved by selector.js against the committed tree of the root
// (`crawl.target {i,status}`; not ok ends the run, `target-<status>`), then
// its native events queued on the virtual clock as separate macrotasks
// (tap: topTouchStart, topTouchEnd 50 ms later; long-press (T19): the same
// with 600 ms between; type: topFocus, topChange, topEndEditing,
// topSubmitEditing, topBlur; toggle: topChange {target, value: !current},
// current = the props' value; scroll-to-end: topScroll then
// topMomentumScrollEnd at the same time, contentOffset.y 10*48 of
// contentSize.height 11*48 in a 48-high viewport; back: RCTDeviceEventEmitter
// hardwareBackPress), and a new horizon of now + span + settleMs. Any other
// kind ends the run before its crawl.event (`action-unknown`). The chain
// offers back, tap, type, toggle and scroll-to-end per candidate, plus
// long-press for a tap candidate whose fiber props hold an onLongPress
// function (so never on Paper, whose op props carry no functions); its
// selector kind is "long-press" so its (state, action) key differs from the
// tap's.
// Event path, recorded once as `crawl.path {eventPath, bridgeless}`: Fabric
// (the dispatcher the model captured from registerEventHandler), else the
// bridgeless callable table (RN$registerCallableModule), else the bridge
// (`__fbBatchedBridge.callFunctionReturnFlushedQueue`). The touch point is
// layout.js's box centre. Plain ES5, no interpolation.
import { sharedSource } from "../../../crawl/shared/load.ts";

const FRAGMENT = `
  // Crawler T18: events + settle loop (boot-host/prelude/events.ts).
  var __hbcCrawl = __hbcHost.crawl.episode !== undefined ? __hbcHost.crawl.episode : null;
  var __hbcCrawlCallables = Object.create(null);
  __hbcCrawlHooks.registerCallableModule = function (name, factory) {
    __hbcCrawlCallables[name] = { factory: factory, mod: null };
  };
  var crawlS = { i: -1, prefix: 0, picked: 0, tried: Object.create(null), path: null, counts: Object.create(null) };
  function crawlArchModel() {
    var f = __hbcCrawlHooks.model("fabric");
    if (f !== null && f.committedRoots().length > 0) return f;
    return __hbcCrawlHooks.model("paper");
  }
  function crawlCallable(name) {
    var c = __hbcCrawlCallables[name];
    if (c === undefined) return null;
    if (c.mod === null) c.mod = c.factory();
    return c.mod;
  }
  function crawlPath() {
    if (crawlS.path === null) {
      var f = __hbcCrawlHooks.model("fabric");
      var bridgeless = Object.keys(__hbcCrawlCallables).length > 0;
      crawlS.path = f !== null && typeof f.eventHandler === "function" ? "fabric" : crawlCallable("RCTEventEmitter") !== null ? "callable" : "bridge";
      emit({ k: "crawl.path", eventPath: crawlS.path, bridgeless: bridgeless });
    }
    return crawlS.path;
  }
  function crawlCall(module, method, args) {
    var m = crawlCallable(module);
    if (m !== null) { m[method].apply(m, args); return; }
    globalThis.__fbBatchedBridge.callFunctionReturnFlushedQueue(module, method, args);
  }
  function crawlAt(at, fn) {
    // det-d2 run loop (clock.ts runLoopJs): a timer at an absolute virtual time.
    __hbcSched.setTimeout(fn, at - __hbcSched.now());
  }
  function crawlFabric(node, name, payload) {
    return function () { __hbcCrawlHooks.model("fabric").eventHandler(node.handle, name, payload); };
  }
  function crawlTouch(node, tree, name, at, end) {
    var b = __hbcCrawlLayout.boxOf(tree, node), c = __hbcCrawlLayout.center(b);
    var touch = { target: node.tag, identifier: 0, pageX: c.x, pageY: c.y, locationX: c.x - b.pageX, locationY: c.y - b.pageY, timestamp: at };
    if (crawlS.path === "fabric") {
      return crawlFabric(node, name, { target: node.tag, identifier: 0, pageX: c.x, pageY: c.y, locationX: touch.locationX, locationY: touch.locationY,
        timestamp: at, touches: end ? [] : [touch], changedTouches: [touch] });
    }
    return function () { crawlCall("RCTEventEmitter", "receiveTouches", [name, [touch], [0]]); };
  }
  function crawlText(node, name, payload) {
    if (crawlS.path === "fabric") return crawlFabric(node, name, payload);
    return function () { crawlCall("RCTEventEmitter", "receiveEvent", [node.tag, name, payload]); };
  }
  function crawlProps(node) { return __hbcCrawlCandidates.fiberProps(node) || node.props || {}; }
  function crawlScroll(node, tree, name) {
    var w = __hbcCrawlLayout.boxOf(tree, node).w;
    return crawlText(node, name, { target: node.tag, contentOffset: { x: 0, y: 10 * 48 }, contentSize: { width: w, height: 11 * 48 },
      layoutMeasurement: { width: w, height: 48 } });
  }
  var CRAWL_KINDS = { tap: "tap", input: "type", toggle: "toggle", scroll: "scroll-to-end" };
  var CRAWL_SPAN = { tap: 50, "long-press": 600, type: 0, toggle: 0, "scroll-to-end": 0, back: 0 };
  // The chain policy: untried (state, action) pairs of this state in seeded order.
  function crawlPick(tree, hash) {
    var opts = [{ kind: "back" }], cands = tree === null ? [] : __hbcCrawlCandidates.find(tree);
    for (var k = 0; k < cands.length; k++) {
      var kind = CRAWL_KINDS[cands[k].kind];
      if (kind === undefined) continue;
      var sel = __hbcCrawlSelector.build(tree, cands[k].node, cands[k].kind);
      if (sel === null) continue;
      opts.push({ kind: kind, sel: sel });
      var fp = __hbcCrawlCandidates.fiberProps(cands[k].node);
      if (kind === "tap" && fp !== null && typeof fp.onLongPress === "function") opts.push({ kind: "long-press", sel: __hbcCrawlSelector.build(tree, cands[k].node, "long-press") });
    }
    var seed = __hbcCrawl.seed !== undefined ? __hbcCrawl.seed : 7, best = null, bestKey = null;
    for (var j = 0; j < opts.length; j++) {
      var key = hash + "|" + JSON.stringify(opts[j].sel !== undefined ? opts[j].sel : "back");
      if (crawlS.tried[key] === true) continue;
      var order = __hbcCrawlSha256.sha256Hex(String(seed) + "|" + key);
      if (best === null || order < bestKey) { best = opts[j]; best.key = key; bestKey = order; }
    }
    return best;
  }
  function crawlNext(tree, hash) {
    var acts = __hbcCrawl.actions || [];
    var a = null;
    if (crawlS.prefix < acts.length) a = acts[crawlS.prefix++];
    else if (crawlS.picked < (__hbcCrawl.chain || 0)) { a = crawlPick(tree, hash); crawlS.picked++; }
    if (a === null) return null;
    crawlS.tried[a.key !== undefined ? a.key : hash + "|" + JSON.stringify(a.sel !== undefined ? a.sel : "back")] = true;
    return a;
  }
  // Called when the queue is drained to the horizon: null = keep going, else the run's end reason.
  function crawlAdvance() {
    var settle = __hbcCrawl.settleMs !== undefined ? __hbcCrawl.settleMs : 2000;
    __hbcClock.advanceTo(__hbcRun.horizonMs);
    if (crawlS.i >= 0) emit({ k: "crawl.settled", i: crawlS.i, t: __hbcSched.now() });
    var m = crawlArchModel(), tree = m === null ? null : m.committed(__hbcRootTag);
    var hash = tree === null ? null : __hbcCrawlStateHash.stateHash(tree);
    emit({ k: "crawl.state", i: crawlS.i, hash: hash, content: tree === null ? null : __hbcCrawlStateHash.contentHash(tree) });
    var a = crawlNext(tree, hash);
    if (a === null) return "drained";
    var span = CRAWL_SPAN[a.kind];
    if (span === undefined) return "action-unknown";
    var i = ++crawlS.i, now = __hbcSched.now(), path = crawlPath();
    emit({ k: "crawl.event", i: i, t: now });
    var rec = { k: "crawl.action", i: i, kind: a.kind };
    if (a.sel !== undefined) rec.sel = a.sel;
    var node = null;
    if (a.kind !== "back") {
      var res = tree === null ? { ok: false, error: "target-unresolved" } : __hbcCrawlSelector.resolve(tree, a.sel);
      if (res.ok) node = res.node;
      if (a.kind === "type") rec.text = typeof a.text === "string" ? a.text : __hbcCrawlTextValues.valueFor(node === null ? null : crawlProps(node));
      emit(rec);
      var status = res.ok ? "ok" : res.error.slice(7);
      emit({ k: "crawl.target", i: i, status: status });
      if (!res.ok) return "target-" + status;
    } else {
      emit(rec);
      emit({ k: "crawl.target", i: i, status: "ok" });
    }
    if (a.kind === "tap" || a.kind === "long-press") {
      crawlAt(now, crawlTouch(node, tree, "topTouchStart", now, false));
      crawlAt(now + span, crawlTouch(node, tree, "topTouchEnd", now + span, true));
    } else if (a.kind === "toggle") {
      var cp = crawlProps(node);
      crawlAt(now, crawlText(node, "topChange", { target: node.tag, value: !cp.value }));
    } else if (a.kind === "scroll-to-end") {
      crawlAt(now, crawlScroll(node, tree, "topScroll"));
      crawlAt(now, crawlScroll(node, tree, "topMomentumScrollEnd"));
    } else if (a.kind === "type") {
      var t = rec.text, n = (crawlS.counts[node.tag] || 0) + 1;
      crawlS.counts[node.tag] = n;
      crawlAt(now, crawlText(node, "topFocus", { target: node.tag }));
      crawlAt(now, crawlText(node, "topChange", { target: node.tag, eventCount: n, text: t }));
      crawlAt(now, crawlText(node, "topEndEditing", { target: node.tag, text: t }));
      crawlAt(now, crawlText(node, "topSubmitEditing", { target: node.tag, text: t }));
      crawlAt(now, crawlText(node, "topBlur", { target: node.tag }));
    } else {
      crawlAt(now, function () { crawlCall("RCTDeviceEventEmitter", "emit", ["hardwareBackPress"]); });
    }
    __hbcRun.horizonMs = now + span + settle;
    return null;
  }
  // Same turn structure as the prelude loop (one virtual task per real turn).
  function crawlLoop() {
    for (;;) {
      var done = __hbcSched.step(__hbcRun.horizonMs, 100000);
      if (done === "drained") done = crawlAdvance();
      if (done !== null) { finish(done); return; }
      if (__hbcRealSetTimeout !== null) { __hbcRealSetTimeout(crawlLoop, 0); return; }
    }
  }
  if (__hbcCrawl !== null) loop = crawlLoop;
`;

/** The fragment text (embeds the shared core it uses). */
export function eventsPrelude(): string {
  return ["sha256", "state-hash", "selector", "candidates", "text-values"].map((n) => "\n" + sharedSource(n)).join("") + "\n" + FRAGMENT;
}
