// two-screen: screen 1 = button -> screen 2, text input echoed into a Text;
// screen 2 = back button and a dead function (neverCalled).
// Mutants (one flag each, one observable difference each):
//   extra-view: screen 2 wraps its content in an extra RCTScrollView (ui.view sequence differs)
//   no-echo: typing does not re-render (one commit fewer after the type step)
//   fn-length: the home title shows String(neverCalled).length (T20 / AT-14: spliced coverage counters
//     change it when the bundle runs from source, so the instrumentation self-check must flag it)
globalThis.__MINI_DRIVE = globalThis.__MINI_DRIVE || ["type:input:hi", "press:next", "press:back"];
__d(function (g, r, i, a, module) {
  var M = r(0), h = M.h, mut = g.__MINI_MUTANT;
  function neverCalled() { return "dead"; }
  function App(s, set) {
    if (s.screen === "details") {
      var body = h("View", {}, h("Text", { testID: "title" }, "Details"), h("Button", { testID: "back", onPress: function () { set({ screen: "home" }); } }, "Back"));
      return mut === "extra-view" ? h("ScrollView", {}, body) : body;
    }
    return h("View", {},
      h("Text", {}, mut === "fn-length" ? "Home " + String(neverCalled).length : "Home"),
      h("Button", { testID: "next", onPress: function () { set({ screen: "details" }); } }, "Next"),
      h("TextInput", { testID: "input", value: s.text || "", onChangeText: function (t) { if (mut === "no-echo") { s.text = t; return; } set({ text: t }); } }),
      h("Text", { testID: "echo" }, s.text || ""));
  }
  M.onBack(function (s, set) { if (s.screen === "details") set({ screen: "home" }); });
  M.AppRegistry.registerComponent("TwoScreen", function () { return App; });
}, 1, [0]);
__r(1);
