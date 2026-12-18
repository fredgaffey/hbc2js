// net-list: fetch("/api/items") on mount renders the item count; "more" fetches page 2 and
// appends. Unanswered (today's stub host never answers) it stays on "Loading"; the driver plays
// the host with respond steps, and a preset __MINI_DRIVE (e.g. [] for the crawler) wins.
// Mutants (one flag each, one observable difference each):
//   extra-fetch: one extra mount request, GET /api/config (one more recorded sendRequest)
//   no-more: the "more" button is absent (one fewer view, no page-2 request)
globalThis.__MINI_DRIVE = globalThis.__MINI_DRIVE || ['respond:200:[{"id":1},{"id":2}]', "press:more", 'respond:200:[{"id":3}]'];
__d(function (g, r, i, a, module) {
  var M = r(0), h = M.h, mut = g.__MINI_MUTANT;
  function App(s, set) {
    return h("View", {},
      h("Text", {}, "Items"),
      h("Text", { testID: "count" }, s.items ? String(s.items.length) : "Loading"),
      mut === "no-more" ? null : h("Button", { testID: "more", onPress: function () {
        M.fetch("/api/items?page=2", {}, function (st, body) { set({ items: (s.items || []).concat(JSON.parse(body)) }); });
      } }, "More"));
  }
  M.useMount(function (set) {
    M.fetch("/api/items", {}, function (st, body) { set({ items: JSON.parse(body) }); });
    if (mut === "extra-fetch") M.fetch("/api/config", {}, null);
  });
  M.AppRegistry.registerComponent("NetList", function () { return App; });
}, 1, [0]);
__r(1);
