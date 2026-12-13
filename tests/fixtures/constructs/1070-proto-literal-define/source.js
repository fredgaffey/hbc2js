// emit-hunt-1214 (E1/E2): object literals whose prototype or whose own
// "__proto__" key interacts with [[Set]]. A literal property is a define:
// it never runs an inherited setter, and a `__proto__:` value that is not an
// object (or null) is ignored. (The own-"__proto__"-key half of E2 is
// adversarial/86: hermesc v84 itself compiles a shorthand `__proto__` as a
// prototype set.) The emitter printed these as `o.k = v` and
// `Object.assign(Object.create(p), {...})` -- [[Set]]s that run setters, and
// an Object.create that throws on a primitive parent.
var P = { set a(v) { print("setter a", v); }, set b(v) { print("setter b"); } };
var o = { __proto__: P, a: 1, b: 2 };
print("o", Object.keys(o).join(), o.a, Object.getPrototypeOf(o) === P);
var o2 = { __proto__: 7, a: 1 };
print("o2", Object.getPrototypeOf(o2) === Object.prototype, o2.a);
var o3 = { __proto__: null, b: 2 };
print("o3", Object.getPrototypeOf(o3), o3.b);
var o4 = { __proto__: "str", c: 3 };
print("o4", Object.getPrototypeOf(o4) === Object.prototype, o4.c);
function mk(p, v) { return { __proto__: p, a: v }; }
print("mk", Object.keys(mk(P, 5)).join(), mk(P, 6).a, Object.getPrototypeOf(mk(undefined, 1)) === Object.prototype);
