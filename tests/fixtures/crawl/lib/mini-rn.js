// Synthetic crawler fixture runtime (no real app, no React): a Metro-shaped
// __d/__r registry, module 0 = "mini-rn" (AppRegistry, a ~60-line renderer
// emitting Paper UIManager ops or Fabric ops with instanceHandle.memoizedProps,
// and a responder mapping receiveTouches / the Fabric event handler to
// onPress / onChangeText). Concatenated before the arch setter and app body
// by tests/support/crawl-fixtures.ts. Arch: globalThis.__MINI_ARCH.
(function (g) {
  var defs = {}, cache = {};
  g.__d = function (f, id, deps) { defs[id] = { f: f, deps: deps || [] }; };
  g.__r = function (id) {
    if (cache[id]) return cache[id].exports;
    var d = defs[id], m = { exports: {} };
    cache[id] = m;
    d.f(g, g.__r, function (x) { return x; }, function (x) { return x; }, m, m.exports, d.deps);
    return m.exports;
  };
})(globalThis);

__d(function (g, r, i, a, module) {
  var VIEW = { View: "RCTView", Text: "RCTText", Button: "RCTView", TextInput: "AndroidTextInput", ScrollView: "RCTScrollView" };
  var reg = {}, state = {}, nextTag = 1, byTestId = {}, byTag = {}, fabricHandler = null;
  var callables = g.__MINI_CALLABLES = {};

  function h(type, props) {
    var kids = [];
    for (var k = 2; k < arguments.length; k++) if (arguments[k] != null && arguments[k] !== false) kids.push(arguments[k]);
    return { type: type, props: props || {}, kids: kids };
  }
  function Ui() { return g.__MINI_ARCH === "fabric" ? g.nativeFabricUIManager : g.nativeModuleProxy.UIManager; }

  // Pre-order build: create the view, then its children, then link them.
  function build(el, rootTag) {
    var fabric = g.__MINI_ARCH === "fabric", ui = Ui();
    var tag = (nextTag += 2), props = {}, p = el.props;
    if (el.type === "Button") { props.accessibilityRole = "button"; props.onClick = true; }
    if (el.type === "TextInput") props.text = p.value;
    if (p.testID) props.testID = p.testID;
    if (p.secureTextEntry) props.secureTextEntry = true;
    var handle = { memoizedProps: {} }, node;
    for (var key in p) handle.memoizedProps[key] = p[key];
    handle.memoizedProps.testID = p.testID;
    byTag[tag] = handle; if (p.testID) byTestId[p.testID] = { tag: tag, handle: handle };
    if (fabric) node = ui.createNode(tag, VIEW[el.type], rootTag, props, handle);
    else ui.createView(tag, VIEW[el.type], rootTag, props);
    var kids = [];
    for (var k = 0; k < el.kids.length; k++) {
      var c = el.kids[k];
      if (el.type === "Button" && typeof c === "string") c = h("Text", {}, c);
      if (typeof c === "string") {
        if (c.length === 0) continue;
        c = h("Raw", { text: c });
        VIEW.Raw = "RCTRawText";
      }
      kids.push(c.type === "Raw" ? raw(c.props.text, rootTag) : build(c, rootTag));
    }
    if (fabric) for (var j = 0; j < kids.length; j++) ui.appendChild(node, kids[j]);
    else ui.setChildren(tag, kids);
    return fabric ? node : tag;
  }
  function raw(text, rootTag) {
    var fabric = g.__MINI_ARCH === "fabric", ui = Ui(), tag = (nextTag += 2);
    if (fabric) return ui.createNode(tag, "RCTRawText", rootTag, { text: text }, { memoizedProps: { text: text } });
    ui.createView(tag, "RCTRawText", rootTag, { text: text });
    return tag;
  }
  function render(rootTag) {
    var ui = Ui(), el = reg.comp(state, set);
    byTestId = {}; byTag = {};
    var top = build(el, rootTag);
    if (g.__MINI_ARCH === "fabric") { var cs = ui.createChildSet(rootTag); ui.appendChildToSet(cs, top); ui.completeRoot(rootTag, cs); }
    else ui.setChildren(rootTag, [top]);
  }
  function set(patch) { for (var k in patch) state[k] = patch[k]; render(reg.rootTag); }

  // Responder: Paper receiveTouches / receiveEvent, Fabric event handler.
  function dispatch(tag, handle, kind, payload) {
    var p = handle.memoizedProps;
    if (kind === "press" && p.onPress) p.onPress();
    if (kind === "changeText" && p.onChangeText) p.onChangeText(payload);
  }
  callables.RCTEventEmitter = {
    receiveTouches: function (name, touches) { if (name === "topTouchEnd") dispatch(touches[0].target, byTag[touches[0].target], "press"); },
    receiveEvent: function (tag, name, payload) { if (name === "topChangeText" || name === "topChange") dispatch(tag, byTag[tag], "changeText", payload.text); },
  };
  // topPress / topChangeText: the scripted driver; topTouchEnd / topChange: RN's own names (the crawler).
  var FABRIC_EVENTS = { topPress: "press", topChangeText: "changeText", topTouchEnd: "press", topChange: "changeText" };
  function fabricEvent(handle, name, payload) { if (FABRIC_EVENTS[name]) dispatch(0, handle, FABRIC_EVENTS[name], payload && payload.text); }

  // Networking: fetch -> Networking.sendRequest (0.72+ shape: method, trackingName, url, headers,
  // data, responseType, incrementalUpdates, timeout, withCredentials, callback(requestId)).
  // Responses arrive as RCTDeviceEventEmitter events: didReceiveNetworkResponse, then Data,
  // then didCompleteNetworkResponse. A host that answers calls the event emitter callable; the
  // driver step "respond:<status>:<body>" plays that host for the oldest unanswered request.
  var listeners = {}, reqs = [], reqSeq = 0, pendingGets = [];
  function on(name, f) { (listeners[name] = listeners[name] || []).push(f); }
  callables.RCTDeviceEventEmitter = {
    emit: function (name) {
      var args = Array.prototype.slice.call(arguments, 1), ls = listeners[name] || [];
      for (var k = 0; k < ls.length; k++) ls[k].apply(null, args);
    },
  };
  // Back: RN's BackHandler listens for RCTDeviceEventEmitter "hardwareBackPress".
  on("hardwareBackPress", function () { if (reg.back) reg.back(state, set); });
  function find(id) { for (var k = 0; k < reqs.length; k++) if (reqs[k].id === id) return reqs[k]; return null; }
  on("didReceiveNetworkResponse", function (id, status) { var q = find(id); if (q) q.status = status; });
  on("didReceiveNetworkData", function (id, data) { var q = find(id); if (q) q.body = data; });
  on("didCompleteNetworkResponse", function (id) {
    var q = find(id);
    if (!q) return;
    reqs.splice(reqs.indexOf(q), 1);
    q.cb(q.status, q.body);
  });
  function fetch(url, opts, cb) {
    opts = opts || {};
    var q = { id: ++reqSeq, cb: cb };
    if (cb) reqs.push(q); // cb === null: fire-and-forget, never answered by the driver
    g.nativeModuleProxy.Networking.sendRequest(opts.method || "GET", "fixture", url, opts.headers || {}, opts.body === undefined ? null : { string: opts.body }, "text", false, 0, true, function (id) { q.id = id; });
  }
  function respond(status, body) {
    if (reqs.length === 0) return;
    var id = reqs[0].id, E = callables.RCTDeviceEventEmitter;
    E.emit("didReceiveNetworkResponse", id, status, {}, "");
    E.emit("didReceiveNetworkData", id, body);
    E.emit("didCompleteNetworkResponse", id, null);
  }

  // Stores. AsyncStorage: callback-style multiGet / multiSet on RNCAsyncStorage; the driver step
  // "reply:<value>" (or "reply:-" for a missing key) answers the oldest pending read.
  var AsyncStorage = {
    getItem: function (key, cb) {
      var done = false;
      function once(v) { if (!done) { done = true; cb(v); } }
      g.nativeModuleProxy.RNCAsyncStorage.multiGet([key], function (err, pairs) { once(pairs && pairs[0] ? pairs[0][1] : null); });
      pendingGets.push({ key: key, cb: once });
    },
    setItem: function (key, value) { g.nativeModuleProxy.RNCAsyncStorage.multiSet([[key, value]], function () {}); },
  };
  // MMKV: the JSI installer. install() defines getStringMMKV / setStringMMKV on the global (the
  // stub host does so from the manifest's installGlobals); reads of a missing key are undefined.
  var mmkvReady = false;
  function mmkvInstall() { if (!mmkvReady) { g.nativeModuleProxy.MMKV.install(); mmkvReady = true; } }
  var mmkv = {
    getString: function (key) { var G = globalThis; mmkvInstall(); var f = G.getStringMMKV; return typeof f === "function" ? f(key) : undefined; },
    set: function (key, value) { var G = globalThis; mmkvInstall(); var f = G.setStringMMKV; if (typeof f === "function") f(key, value); },
  };
  function b64(str) {
    var A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", out = "", bits = 0, n = 0;
    str = str.replace(/-/g, "+").replace(/_/g, "/");
    for (var k = 0; k < str.length; k++) {
      var v = A.indexOf(str.charAt(k));
      if (v < 0) continue;
      bits = (bits << 6) | v; n += 6;
      if (n >= 8) { n -= 8; out += String.fromCharCode((bits >> n) & 255); }
    }
    return out;
  }
  // Client-side JWT exp check (seconds), against Date.now(): the crawl host's virtual clock.
  function jwtValid(token) {
    try { return JSON.parse(b64(String(token).split(".")[1])).exp * 1000 > Date.now(); } catch (e) { return false; }
  }

  // Scripted taps/typing on the virtual clock: "press:<testID>", "type:<testID>:<text>",
  // "respond:<status>:<body>", "reply:<value>"; a step
  // with no pending request/read/target does nothing.
  function drive(steps) {
    steps.forEach(function (s, n) {
      setTimeout(function () {
        var kind = s.slice(0, s.indexOf(":")), rest = s.slice(kind.length + 1);
        if (kind === "respond") { respond(Number(rest.slice(0, rest.indexOf(":"))), rest.slice(rest.indexOf(":") + 1)); return; }
        if (kind === "reply") { var q = pendingGets.shift(); if (q) { var v = rest === "-" ? null : rest; q.cb(v); } return; }
        var parts = s.split(":"), t = byTestId[parts[1]];
        if (!t) return; // an absent target is a no-op (a mutant may drop the control)
        if (g.__MINI_ARCH === "fabric") {
          if (parts[0] === "press") fabricEvent(t.handle, "topPress", {});
          else fabricEvent(t.handle, "topChangeText", { text: parts[2] });
        } else if (parts[0] === "press") callables.RCTEventEmitter.receiveTouches("topTouchEnd", [{ target: t.tag }], [0]);
        else callables.RCTEventEmitter.receiveEvent(t.tag, "topChangeText", { text: parts[2] });
      }, 10 * (n + 1));
    });
  }

  module.exports = {
    h: h, fetch: fetch, AsyncStorage: AsyncStorage, mmkv: mmkv, jwtValid: jwtValid,
    useMount: function (fn) { reg.mount = fn; },
    onBack: function (fn) { reg.back = fn; },
    AppRegistry: {
      registerComponent: function (key, getComponent) { reg.key = key; reg.getComponent = getComponent; },
      runApplication: function (key, params) {
        reg.comp = reg.getComponent(); reg.rootTag = params.rootTag;
        if (g.__MINI_ARCH === "fabric") Ui().registerEventHandler(fabricEvent);
        render(reg.rootTag);
        if (reg.mount) reg.mount(set);
        drive(g.__MINI_DRIVE || []);
      },
    },
  };
  // Callable modules, the way RN exposes them: bridgeless (Fabric) through the host's
  // RN$registerCallableModule when it has one; Paper as the bridge's MessageQueue.
  if (g.__MINI_ARCH === "fabric") {
    if (typeof g.RN$registerCallableModule === "function") {
      g.RN$registerCallableModule("RCTEventEmitter", function () { return callables.RCTEventEmitter; });
      g.RN$registerCallableModule("RCTDeviceEventEmitter", function () { return callables.RCTDeviceEventEmitter; });
    }
  } else {
    g.__fbBatchedBridge = { callFunctionReturnFlushedQueue: function (m, f, args) { callables[m][f].apply(null, args); return null; } };
  }
  // The host reaches the registry the way the new-arch host does.
  g.RN$AppRegistry = module.exports.AppRegistry;
}, 0, []);
