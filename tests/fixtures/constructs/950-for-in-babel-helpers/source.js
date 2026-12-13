// for...in shapes Babel's runtime helpers emit (round-trip residual cause C,
// docs/e2e/ROUNDTRIP-RESIDUAL-1213.md): the loop body is a single guarded
// `if`, so the guard's false arm jumps straight back to the loop head.
function _getRequireWildcardCache(e) {
  if ("function" != typeof WeakMap) return null;
  var r = new WeakMap(), t = new WeakMap();
  return (_getRequireWildcardCache = function (e) { return e ? t : r; })(e);
}
function _interopRequireWildcard(e, r) {
  if (!r && e && e.__esModule) return e;
  if (null === e || "object" != typeof e && "function" != typeof e) return { default: e };
  var t = _getRequireWildcardCache(r);
  if (t && t.has(e)) return t.get(e);
  var n = { __proto__: null }, a = Object.defineProperty && Object.getOwnPropertyDescriptor;
  for (var u in e) if ("default" !== u && {}.hasOwnProperty.call(e, u)) {
    var i = a ? Object.getOwnPropertyDescriptor(e, u) : null;
    i && (i.get || i.set) ? Object.defineProperty(n, u, i) : n[u] = e[u];
  }
  return n.default = e, t && t.set(e, n), n;
}
function _objectWithoutPropertiesLoose(r, e) {
  if (null == r) return {};
  var t = {};
  for (var n in r) if ({}.hasOwnProperty.call(r, n)) {
    if (e.includes(n)) continue;
    t[n] = r[n];
  }
  return t;
}
function _extendsImpl(n) {
  for (var e = 1; e < arguments.length; e++) {
    var t = arguments[e];
    for (var r in t) ({}).hasOwnProperty.call(t, r) && (n[r] = t[r]);
  }
  return n;
}
function countEnumerable(o) {
  var seen = [];
  for (var k in o) {
    if (k.charAt(0) === "_") continue;
    seen.push(k);
  }
  return seen.length;
}

var mod = { a: 1, b: 2, default: 3 };
Object.defineProperty(mod, "g", { enumerable: true, get: function () { return 7; } });
var ns = _interopRequireWildcard(mod);
print("wild:", Object.keys(ns).sort().join(","), ns.g, ns.default === mod);
print("esm:", _interopRequireWildcard({ __esModule: true, x: 1 }).x);
print("prim:", _interopRequireWildcard(5).default);
print("rest:", JSON.stringify(_objectWithoutPropertiesLoose({ a: 1, b: 2, c: 3 }, ["b"])));
print("extends:", JSON.stringify(_extendsImpl({ z: 0 }, { a: 1 }, null, { b: 2 })));
print("count:", countEnumerable({ _p: 1, q: 2, r: 3 }));
