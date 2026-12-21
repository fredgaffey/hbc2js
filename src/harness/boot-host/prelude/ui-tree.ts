// Crawler plan T17 (spec-ui-crawler §3.1, §3.4): the crawl-mode node table.
// hostPrelude (boot-host/index.ts) appends this fragment only when
// `plan.crawl` is set. It embeds shared/tree.js (T04's op model) and
// shared/layout.js (T05's fixed boxes) and assigns `__hbcCrawlHooks`, which
// boot-equiv.ts runHook asks first (DD2 / X1). Every UIManager /
// nativeFabricUIManager op in OPS goes through the model and is recorded as
// `ui.op` (the model's normal form, canonical tags); `ui.view` / `ui.commit`
// are recorded exactly as the B2 host does, so the B1/B2 projection and run
// observation do not move. Fabric ops return the model's node records
// (props, children, instanceHandle). `measure*` / `findSubviewIn` callbacks
// are answered synchronously with the layout box of the node in the tree of
// the last root (in first-commit order) whose committed tree has it (a `ui.measure` record carries the callback
// arguments); an unknown node gets no answer (measureLayout: its onFail).
// Paper view configs come from `plan.crawl.viewConfigs`. Plain ES5, no
// interpolation (AT-27): the plan reaches it only through `__hbcHost`.
import { sharedSource } from "../../../crawl/shared/load.ts";

const FRAGMENT = `
  // Crawler T17: node table + measure boxes (boot-host/prelude/ui-tree.ts).
  var __hbcCrawlOps = {
    paper: { createView: 1, updateView: 1, setChildren: 1, manageChildren: 1, removeSubviewsFromContainerWithID: 1,
      replaceExistingNonRootView: 1, dispatchViewManagerCommand: 1, measure: 1, measureInWindow: 1, measureLayout: 1,
      measureLayoutRelativeToParent: 1, findSubviewIn: 1, setJSResponder: 1, clearJSResponder: 1,
      sendAccessibilityEvent: 1, focus: 1, blur: 1, viewIsDescendantOf: 1 },
    fabric: { createNode: 1, cloneNode: 1, cloneNodeWithNewChildren: 1, cloneNodeWithNewProps: 1,
      cloneNodeWithNewChildrenAndProps: 1, appendChild: 1, createChildSet: 1, appendChildToSet: 1, completeRoot: 1,
      registerEventHandler: 1, dispatchCommand: 1, sendAccessibilityEvent: 1, measure: 1, measureInWindow: 1, measureLayout: 1 }
  };
  var __hbcCrawlModels = { paper: null, fabric: null };
  function crawlModel(arch) {
    if (__hbcCrawlModels[arch] === null) __hbcCrawlModels[arch] = __hbcCrawlTree.createModel(arch);
    return __hbcCrawlModels[arch];
  }
  function crawlTagOf(v) { return v !== null && typeof v === "object" ? v.__hbcNode : v; }
  // Depth-first walk in layout.js order: [{ n, i, up }] (up = parent entry).
  function crawlWalk(tree) {
    var out = [], stack = [{ n: tree, up: null }];
    while (stack.length) {
      var e = stack.pop();
      e.i = out.length;
      out.push(e);
      for (var k = e.n.children.length - 1; k >= 0; k--) stack.push({ n: e.n.children[k], up: e });
    }
    return out;
  }
  // The committed tree of the last root (first-commit order) holding tag, or null.
  function crawlTreeOf(m, tag) {
    var roots = m.committedRoots();
    for (var i = roots.length - 1; i >= 0; i--) {
      var t = m.committed(roots[i]);
      if (t !== null && __hbcCrawlLayout.boxOf(t, { tag: tag }) !== null) return t;
    }
    return null;
  }
  function crawlAnswer(m, tag, cb, args) {
    emit({ k: "call", fn: "ui.measure", args: [m.canon(tag), args], ret: undefined, throws: undefined });
    if (typeof cb === "function") cb.apply(undefined, args);
  }
  function crawlMeasure(m, p, a) {
    var tag = crawlTagOf(a[0]), t = crawlTreeOf(m, tag);
    var b = t === null ? null : __hbcCrawlLayout.boxOf(t, { tag: tag });
    if (p === "measure") { if (b !== null) crawlAnswer(m, tag, a[1], [b.x, b.y, b.w, b.h, b.pageX, b.pageY]); return; }
    if (p === "measureInWindow") { if (b !== null) crawlAnswer(m, tag, a[1], [b.pageX, b.pageY, b.w, b.h]); return; }
    if (p === "measureLayout") {
      var rb = t === null ? null : __hbcCrawlLayout.boxOf(t, { tag: crawlTagOf(a[1]) });
      if (b === null || rb === null) { if (typeof a[2] === "function") a[2](); return; }
      crawlAnswer(m, tag, a[3], [b.x - rb.x, b.y - rb.y, b.w, b.h]);
      return;
    }
    if (p === "measureLayoutRelativeToParent") { if (b !== null) crawlAnswer(m, tag, a[2], [b.x, b.y, b.w, b.h]); return; }
    if (p === "findSubviewIn" && t !== null && a[1] !== null && typeof a[1] === "object") {
      var all = crawlWalk(t), i = Math.floor(Number(a[1][1]) / __hbcCrawlLayout.BOX_H);
      if (!(i >= 0 && i < all.length)) return;
      for (var e = all[i]; e !== null; e = e.up) {
        if (e.n.tag === tag) {
          var hb = __hbcCrawlLayout.boxOf(t, all[i].n);
          crawlAnswer(m, all[i].n.tag, a[2], [all[i].n.tag, hb.x, hb.y, hb.w, hb.h]);
          return;
        }
      }
    }
  }
  __hbcCrawlHooks = {
    model: function (arch) { return __hbcCrawlModels[arch]; },
    runHook: function (name, p, a) {
      var fabric = name === "nativeFabricUIManager";
      if (!fabric && !/UIManager$/.test(name)) return null;
      var arch = fabric ? "fabric" : "paper";
      if (!fabric && (p === "getViewManagerConfig" || p === "getConstantsForViewManager")) {
        var vc = __hbcHost.crawl.viewConfigs;
        if (vc && Object.prototype.hasOwnProperty.call(vc, a[0])) return { v: JSON.parse(JSON.stringify(vc[a[0]])) };
        return null;
      }
      if (!Object.prototype.hasOwnProperty.call(__hbcCrawlOps[arch], p)) return null;
      var m = crawlModel(arch);
      var r = m.apply(p, a);
      emit({ k: "call", fn: "ui.op", args: [m.ops[m.ops.length - 1]], ret: undefined, throws: undefined });
      if (p === "createView" || p === "createNode") emit({ k: "call", fn: "ui.view", args: [String(a[1])], ret: undefined, throws: undefined });
      if (p === "completeRoot" || ((p === "setChildren" || p === "manageChildren") && a[0] === __hbcRootTag)) emit({ k: "call", fn: "ui.commit", args: [p], ret: undefined, throws: undefined });
      if (/^measure|^findSubviewIn$/.test(p)) crawlMeasure(m, p, a);
      return { v: fabric ? r : undefined };
    }
  };
`;

/** The fragment text (embeds the shared core; read once per call). */
export function uiTreePrelude(): string {
  return "\n" + sharedSource("tree") + "\n" + sharedSource("layout") + "\n" + FRAGMENT;
}
