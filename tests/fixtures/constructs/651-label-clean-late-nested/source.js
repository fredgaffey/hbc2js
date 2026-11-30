// A labelled block nested in another labelled block that still needs its
// label (a non-tail `break L0`): once a stage-B rung folds the inner guard
// away, the inner label is unused, but the list holding it is a fragment
// with a `break` to the outer label, which never parses standalone.
function owns(o, k) {
  var skip = k === "default" || o.h?.has(k);
  print("skip " + k + "=" + skip);
  return skip;
}
function pick(o, f) {
  var t = f && o.w?.y;
  if (!t) return -1;
  var u = o?.z;
  print("u=" + u);
  return u;
}
owns({ h: { has: function (k) { return k === "a"; } } }, "a");
owns({ h: { has: function (k) { return k === "a"; } } }, "b");
owns({}, "c");
owns({}, "default");
print(pick({ w: { y: 1 }, z: 9 }, true));
print(pick({ w: { y: 0 } }, true));
print(pick({ z: 2 }, true));
print(pick(null, false));
