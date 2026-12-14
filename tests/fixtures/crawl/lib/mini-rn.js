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
    for (var k = 2; k < arguments.length; k++) kids.push(arguments[k]);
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
    receiveEvent: function (tag, name, payload) { if (name === "topChangeText") dispatch(tag, byTag[tag], "changeText", payload.text); },
  };
  var FABRIC_EVENTS = { topPress: "press", topChangeText: "changeText" };
  function fabricEvent(handle, name, payload) { dispatch(0, handle, FABRIC_EVENTS[name], payload && payload.text); }

  // Scripted taps/typing on the virtual clock: "press:<testID>", "type:<testID>:<text>".
  function drive(steps) {
    steps.forEach(function (s, n) {
      setTimeout(function () {
        var parts = s.split(":"), t = byTestId[parts[1]];
        if (g.__MINI_ARCH === "fabric") {
          if (parts[0] === "press") fabricEvent(t.handle, "topPress", {});
          else fabricEvent(t.handle, "topChangeText", { text: parts[2] });
        } else if (parts[0] === "press") callables.RCTEventEmitter.receiveTouches("topTouchEnd", [{ target: t.tag }], [0]);
        else callables.RCTEventEmitter.receiveEvent(t.tag, "topChangeText", { text: parts[2] });
      }, 10 * (n + 1));
    });
  }

  module.exports = {
    h: h,
    AppRegistry: {
      registerComponent: function (key, getComponent) { reg.key = key; reg.getComponent = getComponent; },
      runApplication: function (key, params) {
        reg.comp = reg.getComponent(); reg.rootTag = params.rootTag;
        if (g.__MINI_ARCH === "fabric") Ui().registerEventHandler(fabricEvent);
        render(reg.rootTag);
        drive(g.__MINI_DRIVE || []);
      },
    },
  };
  // The host reaches the registry the way the new-arch host does.
  g.RN$AppRegistry = module.exports.AppRegistry;
}, 0, []);
