// three-deep: screen 3 is reachable only through screen 2's button.
// Mutant dead-end: screen 2's button does nothing (screen 3 never rendered).
globalThis.__MINI_DRIVE = ["press:next", "press:next"];
__d(function (g, r, i, a, module) {
  var M = r(0), h = M.h, mut = g.__MINI_MUTANT;
  function App(s, set) {
    var n = s.depth || 1;
    if (n === 3) return h("View", {}, h("Text", {}, "Three"));
    return h("View", {},
      h("Text", {}, n === 1 ? "One" : "Two"),
      h("Button", { testID: "next", onPress: function () { if (n === 2 && mut === "dead-end") return; set({ depth: n + 1 }); } }, "Next"));
  }
  M.AppRegistry.registerComponent("ThreeDeep", function () { return App; });
}, 1, [0]);
__r(1);
