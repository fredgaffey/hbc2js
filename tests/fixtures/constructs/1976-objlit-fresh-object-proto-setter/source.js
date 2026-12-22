// findings row 18 (putown-define-1221): an object literal's properties are
// DEFINED on the fresh object (PutNewOwnById / PutOwnBySlotIdx / PutOwnByVal
// with a static key), so an accessor for the same key on Object.prototype
// never runs. A decompiled `o.a = x` / `o["c"] = z` (a [[Set]]) would run the
// inherited setter and leave the object without its own property.
var seen = [];
function trap(key) {
  Object.defineProperty(Object.prototype, key, {
    configurable: true,
    get: function () { return "proto-" + key; },
    set: function (v) { seen.push("set-" + key + ":" + v); },
  });
}
trap("a");
trap("b");
trap("c");
function mk(x, y) {
  return { a: x, b: y };
}
function mkc(x) {
  return { ["c"]: x, a: x + 1 };
}
var o = mk(1, 2);
print(o.a + o.b, Object.keys(o).join(","));
var p = mkc(5);
print(p.c, p.a, Object.keys(p).join(","));
delete Object.prototype.a;
delete Object.prototype.b;
delete Object.prototype.c;
print("seen=" + seen.join(","));
