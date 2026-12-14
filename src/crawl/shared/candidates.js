// Action candidates of a committed tree (crawler build plan T05; spec-ui-crawler §3.2).
// ES5 subset, shared by Node and the Hermes prelude.
//
// find(tree, opts) -> [{kind: tap|input|toggle|scroll, source: fiber|op-props|leaf, node, path}]
// in depth-first tree order. `path` is [[viewName, index among siblings], ...] from below the root.
// Sources, in order of precision, decided per node: fiber props (node.handle.memoizedProps, else
// pendingProps), then op props (Paper heuristics; event props arrive as `true`), and only when
// both find nothing in the whole tree, every non-text leaf (tree order, at most opts.leafCap, 32).
// Excluded: subtrees under pointerEvents "none"; everything outside the top-most visible modal
// (the last visible RCTModalHostView in tree order) when one exists; tap candidates that are
// disabled (accessibilityState.disabled, aria-disabled, disabled === true).
var __hbcCrawlCandidates = (function () {
  "use strict";
  function set(names) {
    var o = {};
    for (var i = 0; i < names.length; i++) o[names[i]] = true;
    return o;
  }
  var TAP_PROPS = ["onPress", "onPressIn", "onLongPress", "onClick", "onResponderGrant", "onResponderRelease",
    "onStartShouldSetResponder", "onStartShouldSetResponderCapture", "onTouchEnd"];
  var ROLES = set(["button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "togglebutton", "imagebutton"]);
  var INPUTS = set(["AndroidTextInput", "RCTSinglelineTextInputView", "RCTMultilineTextInputView", "RCTTextInput"]);
  var SWITCHES = set(["AndroidSwitch", "RCTSwitch"]);
  var SCROLLS = set(["RCTScrollView", "AndroidHorizontalScrollView", "RCTHorizontalScrollView"]);
  var TEXT_ONLY = set(["RCTText", "RCTVirtualText", "RCTRawText", "Text", "RCTTextInlineImage"]);
  var SCROLL_PROPS = ["onScroll", "onMomentumScrollEnd", "onEndReached"];
  var SWITCH_PROPS = ["onChange", "onValueChange"];
  var MODAL = "RCTModalHostView";
  var LEAF_CAP = 32;

  function fiberProps(node) {
    var h = node.handle;
    if (h && typeof h === "object") {
      if (h.memoizedProps && typeof h.memoizedProps === "object") return h.memoizedProps;
      if (h.pendingProps && typeof h.pendingProps === "object") return h.pendingProps;
    }
    return null;
  }
  function anyOf(props, names, fn) {
    if (!props) return false;
    for (var i = 0; i < names.length; i++) {
      var v = props[names[i]];
      if (fn ? typeof v === "function" : v !== undefined && v !== null && v !== false) return true;
    }
    return false;
  }
  function disabled(props) {
    var st = props.accessibilityState;
    return props["aria-disabled"] === true || props.disabled === true || !!(st && typeof st === "object" && st.disabled === true);
  }

  /** The candidate (kind, source) of one node, or null. */
  function classify(node) {
    var fp = fiberProps(node);
    var p = node.props || {};
    var v = node.viewName;
    if (INPUTS[v]) {
      if ((fp && fp.editable === false) || p.editable === false) return null;
      return { kind: "input", source: fp ? "fiber" : "op-props" };
    }
    if (SWITCHES[v]) {
      if ((fp && fp.disabled === true) || p.disabled === true) return null;
      if (fp && anyOf(fp, SWITCH_PROPS, true)) return { kind: "toggle", source: "fiber" };
      if (anyOf(p, SWITCH_PROPS, false)) return { kind: "toggle", source: "op-props" };
      return null;
    }
    if (SCROLLS[v]) {
      if (fp && anyOf(fp, SCROLL_PROPS, true)) return { kind: "scroll", source: "fiber" };
      if (anyOf(p, SCROLL_PROPS, false)) return { kind: "scroll", source: "op-props" };
      return null;
    }
    if (fp && anyOf(fp, TAP_PROPS, true) && !disabled(fp)) return { kind: "tap", source: "fiber" };
    var role = p.accessibilityRole || p.role;
    if (!disabled(p) && (p.accessible === true || p.onClick === true || p.focusable === true || (typeof role === "string" && ROLES[role]))) {
      return { kind: "tap", source: "op-props" };
    }
    return null;
  }

  function copyPath(path) {
    var out = [];
    for (var i = 0; i < path.length; i++) out.push([path[i][0], path[i][1]]);
    return out;
  }

  function find(tree, opts) {
    var cap = opts && typeof opts.leafCap === "number" ? opts.leafCap : LEAF_CAP;
    // top-most visible modal: the last one in tree order
    var top = null;
    (function seek(n) {
      if (n.viewName === MODAL && !(n.props && n.props.visible === false)) top = n;
      for (var i = 0; i < n.children.length; i++) seek(n.children[i]);
    })(tree);
    var found = [];
    var leaves = [];
    var total = 0;
    function visit(n, path, live) {
      total++;
      if (n === top) live = true;
      if (n.props && n.props.pointerEvents === "none") return;
      if (n.viewName === MODAL && (n.props && n.props.visible === false || (n !== top && !live))) return;
      var inLive = top === null || live;
      if (inLive && path.length) {
        var c = classify(n);
        if (c) found.push({ kind: c.kind, source: c.source, node: n, path: copyPath(path) });
        else if (n.children.length === 0 && !TEXT_ONLY[n.viewName] && !INPUTS[n.viewName] && !SWITCHES[n.viewName] && !SCROLLS[n.viewName] && !disabled(n.props || {})) leaves.push({ kind: "tap", source: "leaf", node: n, path: copyPath(path) });
      }
      for (var i = 0; i < n.children.length; i++) {
        var k = n.children[i];
        path.push([k.viewName, i]);
        visit(k, path, live);
        path.pop();
      }
    }
    visit(tree, [], false);
    if (found.length || total <= 1) return found;
    return leaves.slice(0, cap);
  }

  return { LEAF_CAP: LEAF_CAP, fiberProps: fiberProps, classify: classify, find: find };
})();
