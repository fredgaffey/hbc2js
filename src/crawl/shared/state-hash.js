// State hashes of a committed tree (crawler build plan T06; spec-ui-crawler §5.2).
// ES5 subset. Needs the global __hbcCrawlSha256 (shared/sha256.js), looked up at call time.
//
// stateHash: structure only. Per node: viewName, a whitelist of structural props (testID, role,
// accessible, disabled / pointerEvents / editable / visible / secure / keyboard flags, accessibilityState),
// the names of fiber handlers that are functions, and the children. It ignores react tags, text, style
// and scroll position, so it is stable across runs and allocation.
// contentHash: the same, plus the string values of text props (text, value, placeholder, title, labels,
// ...), kept for the report and never used for dedup.
var __hbcCrawlStateHash = (function () {
  "use strict";
  var KEEP = ["testID", "accessibilityRole", "role", "accessible", "focusable", "disabled", "aria-disabled",
    "pointerEvents", "editable", "visible", "secureTextEntry", "keyboardType", "multiline", "onClick",
    "collapsable"];
  var TEXT = ["text", "value", "defaultValue", "placeholder", "title", "label", "alt", "accessibilityLabel",
    "accessibilityHint", "accessibilityValue", "aria-label"];

  function sortedBools(o) {
    var keys = Object.keys(o).sort();
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var v = o[keys[i]];
      if (typeof v === "boolean" || typeof v === "number") out.push([keys[i], v]);
    }
    return out;
  }

  function handlers(node) {
    var h = node.handle;
    var fp = h && typeof h === "object" ? h.memoizedProps || h.pendingProps : null;
    var out = [];
    if (fp && typeof fp === "object") {
      var keys = Object.keys(fp).sort();
      for (var i = 0; i < keys.length; i++) if (typeof fp[keys[i]] === "function") out.push(keys[i]);
    }
    return out;
  }

  function shape(node, withText) {
    var p = node.props || {};
    var kept = [];
    for (var i = 0; i < KEEP.length; i++) {
      var v = p[KEEP[i]];
      if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") kept.push([KEEP[i], v]);
    }
    if (p.accessibilityState && typeof p.accessibilityState === "object") kept.push(["accessibilityState", sortedBools(p.accessibilityState)]);
    var rec = [node.viewName, kept, handlers(node)];
    if (withText) {
      var texts = [];
      for (var j = 0; j < TEXT.length; j++) if (typeof p[TEXT[j]] === "string") texts.push([TEXT[j], p[TEXT[j]]]);
      rec.push(texts);
    }
    var kids = [];
    for (var k = 0; k < node.children.length; k++) kids.push(shape(node.children[k], withText));
    rec.push(kids);
    return rec;
  }

  function digest(tree, withText) {
    return __hbcCrawlSha256.sha256Hex(JSON.stringify(shape(tree, withText)));
  }

  return {
    stateHash: function (tree) { return digest(tree, false); },
    contentHash: function (tree) { return digest(tree, true); }
  };
})();
