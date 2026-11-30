// A method call `o.m(a)` hermesc compiles as GetById + argument work + Call,
// with the callee register reused for scratch elsewhere in the frame. Before
// reg-split call-shape's R3e (read `F = R.P`, then the call) refuses because
// F has other writes; after the split it may still refuse when the call is
// not the statement's first effect in a form R3e recognises (an `if` test,
// a store into a member, a computed key). Every call here reads its method
// off an object with a getter that counts reads, so a fold that read the
// method twice or out of order would change the printed trace.
var reads = 0;
function counted(o, name) {
  var m = o[name];
  Object.defineProperty(o, name, { get: function () { reads++; print("get " + name); return m; }, configurable: true });
  return o;
}
var mathish = counted({ max: function (a, b) { print("max " + a + " " + b); return a > b ? a : b; } }, "max");
var str = counted({ code: function (i) { print("code " + i); return i % 3; } }, "code");
function makeFilter(state) {
  return function (e) {
    if (state.entryTypes.has(e.entryType)) {
      var d = state.entryTypes.get(e.entryType);
      return e.duration >= (d == null ? 0 : d);
    }
    return false;
  };
}
function makeWidths(w, m) {
  return function (t, k) {
    for (var j = 0; j < k; j++) {
      t[j] = m.max(w[j], t.length + j);
    }
    return t;
  };
}
function makeDecode(tab) {
  return function (s, i, n) {
    var out = 0;
    while (i < n) {
      var c = tab[s.code(i)] << 2;
      var d = tab[s.code(i + 1)] >> 1;
      out = out + c + d;
      i = i + 2;
    }
    return out;
  };
}
var types = { has: function (x) { print("has " + x); return x > 1; }, get: function (x) { return x * 2; } };
var f = makeFilter({ entryTypes: counted(types, "has") });
print([{ entryType: 1, duration: 5 }, { entryType: 2, duration: 3 }, { entryType: 3, duration: 9 }].filter(f).length);
print(makeWidths([4, 1, 9], mathish)([1, 5, 2], 3).join(","));
print(makeDecode([10, 20, 30])(str, 0, 4));
print(reads);
