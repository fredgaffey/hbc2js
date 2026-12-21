// controls (crawler T19): a Switch, a button with onLongPress and a list ScrollView with
// onEndReached, for the toggle, long-press and scroll-to-end actions. The driver steps
// "toggle:agree", "longpress:hold" and "scrollend:list" play the host; a preset __MINI_DRIVE
// (e.g. [] for the crawler) wins. onEndReached sends one fire-and-forget page-2 request.
// Mutants (one flag each, one observable difference each):
//   no-end-reached: the list has no onEndReached (no page-2 request; still scrollable via onScroll)
//   no-long-press: the button has no onLongPress (a long press is a press: "pressed", not "long")
//   stuck-switch: onValueChange ignores the value (the switch stays "off")
globalThis.__MINI_DRIVE = globalThis.__MINI_DRIVE || ["toggle:agree", "longpress:hold", "scrollend:list"];
__d(function (g, r, i, a, module) {
  var M = r(0), h = M.h, mut = g.__MINI_MUTANT;
  function App(s, set) {
    var list = { testID: "list", onScroll: function () {} };
    if (mut !== "no-end-reached") list.onEndReached = function () { M.fetch("/api/items?page=2", {}, null); };
    var hold = { testID: "hold", onPress: function () { set({ held: "pressed" }); } };
    if (mut !== "no-long-press") hold.onLongPress = function () { set({ held: "long" }); };
    return h("View", {},
      h("Switch", { testID: "agree", value: !!s.agree, onValueChange: function (v) { set({ agree: mut === "stuck-switch" ? false : v }); } }),
      h("Text", { testID: "agree-state" }, s.agree ? "on" : "off"),
      h("Button", hold, "Hold"),
      h("Text", { testID: "held" }, s.held || "none"),
      h("ScrollView", list, h("Text", {}, "Item 1"), h("Text", {}, "Item 2")));
  }
  M.AppRegistry.registerComponent("Controls", function () { return App; });
}, 1, [0]);
__r(1);
