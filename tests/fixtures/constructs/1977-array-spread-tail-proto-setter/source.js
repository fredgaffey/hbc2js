// findings row 18 (putown-define-1221): the elements after a spread in an
// array literal are DEFINED on the fresh array (PutOwnByVal / DefineOwnByVal
// at a computed index), so an index accessor on Array.prototype never runs.
// A decompiled `arr[n] = v` (a [[Set]]) would run it and leave a hole. The
// log is a string, so the setter itself never stores into an array.
var seen = "";
for (var i = 1; i < 3; i++) {
  (function (k) {
    Object.defineProperty(Array.prototype, String(k), {
      configurable: true,
      get: function () { return "proto" + k; },
      set: function (v) { seen += " set" + k + ":" + v; },
    });
  })(i);
}
function tail(xs, x, y) {
  return [...xs, x, y];
}
var a = tail([1], 2, 3);
print(a.length, a.join(","), a.hasOwnProperty(1), a.hasOwnProperty(2));
var b = tail([], 7, 8);
print(b.length, b.join(","), b.hasOwnProperty(1));
for (var j = 1; j < 3; j++) delete Array.prototype[j];
print("seen=" + seen);
