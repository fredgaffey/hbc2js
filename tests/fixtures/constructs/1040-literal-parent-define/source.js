// hunt5-1214: an object literal with a `__proto__:` parent defines its other
// keys (CreateDataProperty); it never runs the parent's setters and never
// trips a getter-only parent property. Hermes builds it with
// NewObjectWithParent + PutNewOwnById (v84-v96) or
// NewObjectWithBufferAndParent (v98+). A primitive parent falls back to
// Object.prototype.
var log = [];
var P = {
  set a(v) { log.push('setA' + v); },
  set b(v) { log.push('setB'); },
  get c() { return 'pc'; }
};
function mk(x) { return { __proto__: P, a: x, b: function () { return 1; }, c: x + 1 }; }
var o = mk(5);
print(Object.keys(o).join(), o.a, typeof o.b, o.c, log.join('|'));
function mk2(x) { return { __proto__: P, a: x, d: 1 }; }
var o2 = mk2(6);
print(Object.keys(o2).join(), o2.a, o2.c, log.join('|'));
function mk3(p, x) { return { __proto__: p, x: x }; }
var o4 = mk3(7, 2);
print(Object.getPrototypeOf(o4) === Object.prototype, o4.x);
var o5 = mk3(null, 3);
print(Object.getPrototypeOf(o5), o5.x);
