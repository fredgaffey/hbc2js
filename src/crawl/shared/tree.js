// Op-stream tree model for the crawl host (crawler build plan T04; spec-ui-crawler §3.1, §6.2).
//
// Shared by Node (via load.ts) and the Hermes VM prelude, so it stays in the ES5 subset: var only,
// no arrows, classes, template literals, Map/Set, Symbol or host APIs (checked by
// tests/gate/crawl/sha256.test.ts).
//
// A model consumes UIManager ops (Paper: createView / updateView / setChildren / manageChildren /
// ...; Fabric: createNode / clone* / appendChild / createChildSet / appendChildToSet / completeRoot)
// and keeps:
//   - the committed tree per root. Paper: the live tree reachable from every root that has had a
//     root setChildren / manageChildren (Paper mutations apply to the screen immediately). Fabric:
//     the child set of the last completeRoot for that root; nodes are persistent records, so a
//     clone never changes a node already committed.
//   - `ops`: the `ui.op` normal form of every op, with react tags renumbered by first appearance
//     (the op's root tag first, root = 0), props with sorted keys, functions as "<fn>", Fabric host
//     nodes as {"$node": canonicalTag} and child sets as {"$set": n}.
//   - `results`: the value each op returned (Fabric host node records and child sets).
var __hbcCrawlTree = (function () {
  "use strict";
  var ROOT_VIEW = "<root>";
  var MAX_DEPTH = 256;
  var PAPER_TAG_FIRST = {
    measure: 1, measureInWindow: 1, measureLayout: 1, measureLayoutRelativeToParent: 1, findSubviewIn: 1,
    setJSResponder: 1, sendAccessibilityEvent: 1, focus: 1, blur: 1, viewIsDescendantOf: 1
  };

  function hasOwn(o, k) {
    return Object.prototype.hasOwnProperty.call(o, k);
  }
  function isArray(x) {
    return Object.prototype.toString.call(x) === "[object Array]";
  }
  function list(x) {
    return isArray(x) ? x : [];
  }
  /** Shallow merge; a null value deletes the prop, undefined is ignored. Returns a new object. */
  function mergeProps(base, update) {
    var out = {};
    var k;
    if (base) for (k in base) if (hasOwn(base, k)) out[k] = base[k];
    if (update && typeof update === "object") {
      for (k in update) {
        if (!hasOwn(update, k)) continue;
        if (update[k] === null) delete out[k];
        else if (update[k] !== undefined) out[k] = update[k];
      }
    }
    return out;
  }
  function isHostNode(v) {
    return v !== null && typeof v === "object" && typeof v.__hbcNode === "number";
  }
  function isChildSet(v) {
    return v !== null && typeof v === "object" && typeof v.__hbcChildSet === "number";
  }

  function normValueAt(v, model, depth) {
    if (typeof v === "function") return "<fn>";
    if (v === null || typeof v !== "object") return v;
    if (depth > 64) return "<deep>";
    if (isHostNode(v)) return { $node: model ? model._see(v.__hbcNode) : v.__hbcNode };
    if (isChildSet(v)) return { $set: v.__hbcChildSet };
    var i;
    if (isArray(v)) {
      var arr = [];
      for (i = 0; i < v.length; i++) {
        var x = normValueAt(v[i], model, depth + 1);
        arr.push(x === undefined ? null : x);
      }
      return arr;
    }
    var keys = Object.keys(v).sort();
    var out = {};
    for (i = 0; i < keys.length; i++) {
      var y = normValueAt(v[keys[i]], model, depth + 1);
      if (y !== undefined) out[keys[i]] = y;
    }
    return out;
  }
  /** Normal form of a prop / arg value (see header). With a model, host nodes get canonical tags. */
  function normValue(v, model) {
    return normValueAt(v, model || null, 0);
  }

  function createModel(arch) {
    if (arch !== "paper" && arch !== "fabric") throw new Error("tree: arch must be \"paper\" or \"fabric\"");
    var m = { arch: arch, ops: [], results: [], eventHandler: null };
    var canonOf = {};
    var nextCanon = 0;
    var nodes = {}; // Paper: "t" + tag -> {tag, viewName, props, children: [tags], isRoot}
    var roots = []; // committed root tags, in first-commit order
    var rootSeen = {};
    var fabricRoots = {}; // Fabric: "t" + rootTag -> committed node records
    var nextSet = 0;

    function see(tag) {
      var k = "t" + tag;
      if (!hasOwn(canonOf, k)) canonOf[k] = nextCanon++;
      return canonOf[k];
    }
    function seeAll(tags) {
      var out = [];
      for (var i = 0; i < tags.length; i++) out.push(see(tags[i]));
      return out;
    }
    function markCommitted(rootTag) {
      if (!hasOwn(rootSeen, "t" + rootTag)) {
        rootSeen["t" + rootTag] = true;
        roots.push(rootTag);
      }
    }
    function paperNode(tag) {
      return hasOwn(nodes, "t" + tag) ? nodes["t" + tag] : null;
    }
    function ensureRoot(tag) {
      var n = paperNode(tag);
      if (!n) {
        n = { tag: tag, viewName: ROOT_VIEW, props: {}, children: [], isRoot: true };
        nodes["t" + tag] = n;
      }
      return n;
    }
    function containerChanged(n) {
      if (n.isRoot) markCommitted(n.tag);
    }
    function hostNode(v, opName) {
      if (!isHostNode(v)) throw new Error("tree: " + opName + ": expected a host node");
      return v;
    }
    function mkNode(tag, viewName, props, children, handle) {
      return { __hbcNode: tag, tag: tag, viewName: viewName, props: props, children: children, handle: handle };
    }

    function applyPaper(name, a) {
      var n, i, c;
      switch (name) {
        case "createView":
          c = see(a[2]);
          ensureRoot(a[2]);
          nodes["t" + a[0]] = { tag: a[0], viewName: a[1], props: mergeProps(null, a[3]), children: [], isRoot: false };
          return [{ op: name, tag: see(a[0]), viewName: a[1], root: c, props: normValue(a[3] || {}, m) }];
        case "updateView":
          n = paperNode(a[0]);
          if (n) n.props = mergeProps(n.props, a[2]);
          return [{ op: name, tag: see(a[0]), viewName: a[1], props: normValue(a[2] || {}, m) }];
        case "setChildren":
          n = paperNode(a[0]) || ensureRoot(a[0]);
          c = see(a[0]);
          n.children = list(a[1]).slice();
          containerChanged(n);
          return [{ op: name, tag: c, children: seeAll(list(a[1])) }];
        case "manageChildren": {
          n = paperNode(a[0]) || ensureRoot(a[0]);
          c = see(a[0]);
          var moveFrom = list(a[1]), moveTo = list(a[2]), addTags = list(a[3]), addAt = list(a[4]), removeAt = list(a[5]);
          var cur = n.children, drop = {}, kept = [], ins = [];
          for (i = 0; i < moveFrom.length; i++) drop["i" + moveFrom[i]] = true;
          for (i = 0; i < removeAt.length; i++) drop["i" + removeAt[i]] = true;
          for (i = 0; i < cur.length; i++) if (!drop["i" + i]) kept.push(cur[i]);
          for (i = 0; i < moveFrom.length; i++) {
            if (moveFrom[i] >= 0 && moveFrom[i] < cur.length) ins.push({ at: moveTo[i], tag: cur[moveFrom[i]], seq: i });
          }
          for (i = 0; i < addTags.length; i++) ins.push({ at: addAt[i], tag: addTags[i], seq: moveFrom.length + i });
          ins.sort(function (x, y) { return x.at - y.at || x.seq - y.seq; });
          for (i = 0; i < ins.length; i++) kept.splice(Math.min(Math.max(ins[i].at, 0), kept.length), 0, ins[i].tag);
          n.children = kept;
          containerChanged(n);
          return [{ op: name, tag: c, moveFrom: moveFrom.slice(), moveTo: moveTo.slice(), add: seeAll(addTags),
            addAt: addAt.slice(), removeAt: removeAt.slice() }];
        }
        case "removeSubviewsFromContainerWithID":
          n = paperNode(a[0]);
          if (n) {
            n.children = [];
            containerChanged(n);
          }
          return [{ op: name, tag: see(a[0]) }];
        case "replaceExistingNonRootView": {
          var oldC = see(a[0]);
          var newC = see(a[1]);
          for (var k in nodes) {
            if (!hasOwn(nodes, k)) continue;
            var ch = nodes[k].children;
            for (i = 0; i < ch.length; i++) if (ch[i] === a[0]) ch[i] = a[1];
          }
          return [{ op: name, tag: oldC, with: newC }];
        }
        case "dispatchViewManagerCommand":
          return [{ op: name, tag: see(a[0]), command: normValue(a[1], m), args: normValue(a[2] === undefined ? [] : a[2], m) }];
        default:
          if (hasOwn(PAPER_TAG_FIRST, name) && typeof a[0] === "number") {
            c = see(a[0]);
            var rest = a.slice(1);
            if ((name === "measureLayout" || name === "viewIsDescendantOf") && typeof rest[0] === "number") rest[0] = { $tag: see(rest[0]) };
            return [{ op: name, tag: c, args: normValue(rest, m) }];
          }
          return [{ op: name, args: normValue(a, m) }];
      }
    }

    function applyFabric(name, a) {
      var n, c, r, i;
      switch (name) {
        case "createNode":
          c = see(a[2]);
          r = mkNode(a[0], a[1], mergeProps(null, a[3]), [], a[4] === undefined ? null : a[4]);
          return [{ op: name, tag: see(a[0]), viewName: a[1], root: c, props: normValue(a[3] || {}, m) }, r];
        case "cloneNode":
        case "cloneNodeWithNewChildren":
          n = hostNode(a[0], name);
          r = mkNode(n.tag, n.viewName, n.props, name === "cloneNode" ? n.children.slice() : [], n.handle);
          return [{ op: name, tag: see(n.tag) }, r];
        case "cloneNodeWithNewProps":
        case "cloneNodeWithNewChildrenAndProps":
          n = hostNode(a[0], name);
          r = mkNode(n.tag, n.viewName, mergeProps(n.props, a[1]),
            name === "cloneNodeWithNewProps" ? n.children.slice() : [], n.handle);
          return [{ op: name, tag: see(n.tag), props: normValue(a[1] || {}, m) }, r];
        case "appendChild":
          n = hostNode(a[0], name);
          n.children.push(hostNode(a[1], name));
          return [{ op: name, tag: see(n.tag), child: see(a[1].tag) }];
        case "createChildSet":
          c = see(a[0]);
          r = { __hbcChildSet: nextSet++, root: a[0], nodes: [] };
          return [{ op: name, root: c, set: r.__hbcChildSet }, r];
        case "appendChildToSet":
          if (!isChildSet(a[0])) throw new Error("tree: appendChildToSet: expected a child set");
          a[0].nodes.push(hostNode(a[1], name));
          return [{ op: name, set: a[0].__hbcChildSet, child: see(a[1].tag) }];
        case "completeRoot": {
          c = see(a[0]);
          var set = isChildSet(a[1]) ? a[1].nodes.slice() : [];
          fabricRoots["t" + a[0]] = set;
          markCommitted(a[0]);
          var kids = [];
          for (i = 0; i < set.length; i++) kids.push(see(set[i].tag));
          return [{ op: name, root: c, children: kids }];
        }
        case "registerEventHandler":
          m.eventHandler = a[0];
          return [{ op: name }];
        case "dispatchCommand":
          return [{ op: name, tag: see(hostNode(a[0], name).tag), command: normValue(a[1], m),
            args: normValue(a[2] === undefined ? [] : a[2], m) }];
        case "sendAccessibilityEvent":
          return [{ op: name, tag: see(hostNode(a[0], name).tag), event: normValue(a[1], m) }];
        default:
          return [{ op: name, args: normValue(a, m) }];
      }
    }

    function snapPaper(tag, depth, onPath) {
      var n = paperNode(tag);
      if (!n || depth > MAX_DEPTH || hasOwn(onPath, "t" + tag)) return null;
      onPath["t" + tag] = true;
      var kids = [];
      for (var i = 0; i < n.children.length; i++) {
        var s = snapPaper(n.children[i], depth + 1, onPath);
        if (s) kids.push(s);
      }
      delete onPath["t" + tag];
      return { tag: n.tag, viewName: n.viewName, props: n.props, handle: null, children: kids };
    }
    function snapFabric(rec, depth) {
      var kids = [];
      if (depth < MAX_DEPTH) for (var i = 0; i < rec.children.length; i++) kids.push(snapFabric(rec.children[i], depth + 1));
      return { tag: rec.tag, viewName: rec.viewName, props: rec.props, handle: rec.handle, children: kids };
    }

    m._see = see;
    m.apply = function (name, args) {
      var a = isArray(args) ? args : [];
      var out = arch === "paper" ? applyPaper(name, a) : applyFabric(name, a);
      m.ops.push(out[0]);
      m.results.push(out[1]);
      return out[1];
    };
    m.committedRoots = function () {
      return roots.slice();
    };
    m.committed = function (rootTag) {
      var root = rootTag === undefined ? roots[0] : rootTag;
      if (root === undefined || !hasOwn(rootSeen, "t" + root)) return null;
      if (arch === "paper") return snapPaper(root, 0, {});
      var set = fabricRoots["t" + root];
      var kids = [];
      for (var i = 0; i < set.length; i++) kids.push(snapFabric(set[i], 1));
      return { tag: root, viewName: ROOT_VIEW, props: {}, handle: null, children: kids };
    };
    m.canon = function (tag) {
      return hasOwn(canonOf, "t" + tag) ? canonOf["t" + tag] : null;
    };
    m.canonTree = function canonTree(t) {
      var kids = [];
      for (var i = 0; i < t.children.length; i++) kids.push(canonTree(t.children[i]));
      return { tag: see(t.tag), viewName: t.viewName, props: normValue(t.props, m), children: kids };
    };
    return m;
  }

  /** Replay a JSON op list. An argument {"ref": k} stands for the value op k returned. */
  function replay(arch, ops) {
    var m = createModel(arch);
    for (var i = 0; i < ops.length; i++) {
      var args = list(ops[i].args).slice();
      for (var j = 0; j < args.length; j++) {
        var x = args[j];
        if (x !== null && typeof x === "object" && !isArray(x) && Object.keys(x).length === 1 && typeof x.ref === "number") {
          args[j] = m.results[x.ref];
        }
      }
      m.apply(ops[i].op, args);
    }
    return m;
  }

  return { ROOT_VIEW: ROOT_VIEW, createModel: createModel, replay: replay, normValue: normValue, mergeProps: mergeProps };
})();
