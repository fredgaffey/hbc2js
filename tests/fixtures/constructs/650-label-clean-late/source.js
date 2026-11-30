// Labelled blocks the structurer needed for an optional chain's / a
// destructuring default's skip edge: once a stage-B rung folds the guard
// away, the label is unused (or used only by a final break) in the output.
function notify(r, e) {
  var h = r.handlers;
  h.onStart?.(e);
  var n = r.count;
  print("n=" + n);
  return n;
}
function first(o, k) {
  var v = o?.[k]?.value;
  print("v=" + v);
  return v;
}
function pair(a) {
  var [x, y = 5] = a;
  print("x=" + x + " y=" + y);
  return x + y;
}
notify({ handlers: { onStart: function (e) { print("start " + e); } }, count: 2 }, "go");
notify({ handlers: {}, count: 3 }, "no");
print(first({ a: { value: 7 } }, "a"));
print(first(null, "a"));
print(first({}, "b"));
print(pair([1]));
print(pair([1, 2]));
