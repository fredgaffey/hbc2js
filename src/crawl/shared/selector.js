// Selectors: how a saved action names its target (crawler build plan T06; spec-ui-crawler §3.3).
// ES5 subset, shared by Node and the Hermes prelude.
//
// A selector is {path: [[viewName, index among siblings], ...] from below the root, testID?, role?, kind}.
// A react tag is allocation-dependent and never stored. The only strings taken from props are
// testID and role (accessibilityRole / role); text props never enter a selector.
// resolve: a testID, when present, wins over path (0 matches -> target-unresolved, >1 -> target-ambiguous);
// otherwise the path is followed and role, when stored, must match.
var __hbcCrawlSelector = (function () {
  "use strict";

  function roleOf(node) {
    var p = node.props || {};
    var r = p.accessibilityRole || p.role;
    return typeof r === "string" ? r : undefined;
  }

  function pathTo(tree, node) {
    var found = null;
    var path = [];
    (function visit(n) {
      if (found) return;
      if (n === node || (n.tag === node.tag && n.viewName === node.viewName)) { found = path.slice(); return; }
      for (var i = 0; i < n.children.length && !found; i++) {
        path.push([n.children[i].viewName, i]);
        visit(n.children[i]);
        path.pop();
      }
    })(tree);
    return found;
  }

  /** Selector for `node` of `tree`, or null if the node is not in the tree. */
  function build(tree, node, kind) {
    var path = pathTo(tree, node);
    if (path === null) return null;
    var sel = { path: path };
    var p = node.props || {};
    if (typeof p.testID === "string" && p.testID !== "") sel.testID = p.testID;
    var role = roleOf(node);
    if (role !== undefined) sel.role = role;
    sel.kind = kind;
    return sel;
  }

  /** {ok: true, node} or {ok: false, error: "target-unresolved" | "target-ambiguous"}. */
  function resolve(tree, sel) {
    if (typeof sel.testID === "string") {
      var hits = [];
      (function visit(n) {
        if (n.props && n.props.testID === sel.testID) hits.push(n);
        for (var i = 0; i < n.children.length; i++) visit(n.children[i]);
      })(tree);
      if (hits.length === 1) return { ok: true, node: hits[0] };
      return { ok: false, error: hits.length === 0 ? "target-unresolved" : "target-ambiguous" };
    }
    var cur = tree;
    for (var i = 0; i < sel.path.length; i++) {
      var step = sel.path[i];
      var next = cur.children[step[1]];
      if (!next || next.viewName !== step[0]) return { ok: false, error: "target-unresolved" };
      cur = next;
    }
    if (typeof sel.role === "string" && roleOf(cur) !== sel.role) return { ok: false, error: "target-unresolved" };
    return { ok: true, node: cur };
  }

  return { build: build, resolve: resolve };
})();
