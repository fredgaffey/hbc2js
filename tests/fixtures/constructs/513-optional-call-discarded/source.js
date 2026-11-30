"use strict";
// optional-chain: optional calls whose result is discarded (statement form).
// Source `x?.(a)`, `o.m?.(a)`, `o?.m(a)`, `a?.b.c()` as statements lower to
// `L: { ...; if (X == null) break L; Reflect.apply(X, B, [...]); break L; }`
// (or a plain call) with no result register — no reset, no commit.
var log = [];
function cb(x) { log.push("cb" + x); return x; }
function f1(fn, a) { fn?.(a); return log.length; }
function f2(o, a) { o.m?.(a); return log.length; }
function f3(o, a) { o?.m(a); return log.length; }
function f4(a) { a?.b.c(log.length); return log.length; }
function f5(o, a) { o?.m?.(a, a); return log.length; }
function side(t) { log.push("side" + t); return t; }
function f6(o) { o?.m(side(1)); return log.length; }
var obj = {
  tag: "obj",
  m: function (a, b) { log.push(this.tag + ":" + a + (b === undefined ? "" : "," + b)); },
  b: { tag: "b", c: function (n) { log.push(this.tag + "#" + n); } },
};
var getterHits = 0;
var g = { get m() { getterHits++; return obj.m; }, tag: "g" };
print([
  f1(cb, 1), f1(null, 2), f1(undefined, 3),
  f2(obj, 4), f2({}, 5), f2({ m: null, tag: "n" }, 6), f2(g, 7),
  f3(obj, 8), f3(null, 9),
  f4(obj), f4(null), f4(undefined),
  f5(obj, 10), f5(null, 11), f5({}, 12),
  f6(obj), f6(null),
  getterHits,
].join(","));
print(log.join(","));
