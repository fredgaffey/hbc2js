// Register reuse at a loop header and inside one statement: a do-while test
// that only ever reads the body's own redefinition, a while test after a
// redefinition on every path, and a call whose argument list redefines a
// temp before reading it. The may-skip-the-kill cases must keep one variable.
function scan(xs) {
  var first = xs.length;
  print("len " + first);
  var i = 0;
  var cur;
  do {
    cur = xs[i];
    print("cur " + cur);
    i++;
  } while (cur < 3 && i < xs.length);
  return i;
}
function settle(o) {
  var v = o.a;
  print("v " + v);
  if (o.flag) v = 1;
  else v = 2;
  while (v < 5) v = v + 2;
  return v;
}
function maybe(o) {
  var v = o.a;
  print("v0 " + v);
  do {
    if (o.flag) v = o.b;
  } while (v < 0);
  return v;
}
function fmt(kind, val) {
  if (kind === "s") {
    var q = "'";
    return q + String(val) + q;
  }
  if (kind === "n") return describe("" + val, "number");
  if (kind === "b") return describe("" + val, "boolean");
  return describe(String(val), "other");
}
function describe(text, tag) {
  return tag + ":" + text;
}
print(scan([1, 2, 5, 7]));
print(scan([9]));
print(settle({ a: 3, flag: true }));
print(settle({ a: 3, flag: false }));
print(maybe({ a: 4, flag: false, b: -1 }));
print(fmt("s", 1));
print(fmt("n", 2));
print(fmt("b", true));
print(fmt("x", null));
