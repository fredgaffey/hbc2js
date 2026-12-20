// Deterministic measure boxes (crawler build plan T05; spec-ui-crawler §3.4). The host has no Yoga:
// the box of a node is fixed by its depth-first index (root = 0): x = 0, y = 48 * index, w = 360,
// h = 48; page coordinates equal local ones. Used identically on both sides. ES5 subset.
var __hbcCrawlLayout = (function () {
  "use strict";
  var W = 360;
  var H = 48;

  function boxAt(i) {
    return { x: 0, y: H * i, w: W, h: H, pageX: 0, pageY: H * i };
  }

  /** Boxes of every node in depth-first order, index-aligned. */
  function boxes(tree) {
    var out = [];
    var stack = [tree];
    while (stack.length) {
      var n = stack.pop();
      var i = out.length;
      out.push({ x: 0, y: H * i, w: W, h: H });
      for (var k = n.children.length - 1; k >= 0; k--) stack.push(n.children[k]);
    }
    return out;
  }

  /** The box of `node` (matched by tag) in `tree`, or null. */
  function boxOf(tree, node) {
    var i = 0;
    var stack = [tree];
    while (stack.length) {
      var n = stack.pop();
      if (n.tag === node.tag) return boxAt(i);
      i++;
      for (var k = n.children.length - 1; k >= 0; k--) stack.push(n.children[k]);
    }
    return null;
  }

  /** Where a touch is delivered: the box centre. */
  function center(box) {
    return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  }

  return { BOX_W: W, BOX_H: H, boxes: boxes, boxOf: boxOf, center: center };
})();
