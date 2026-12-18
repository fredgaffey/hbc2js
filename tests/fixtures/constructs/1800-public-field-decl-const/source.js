// public-fields rung (spec 24 section 13): every seeded constant lifts to a
// field declaration; the constructor stays because it has a parameter.
class C {
  a = 1; s = "x"; n = null; t = true;
  constructor(v) { this.v = v; }
  set a(x) { print("setter a", x); }
  get t() { return 99; }
}
var c = new C(5);
print(Object.keys(c).join(), c.a, c.s, c.n, c.t, c.v, C.length);
var d = Object.getOwnPropertyDescriptor(c, "a");
print(d.writable, d.enumerable, d.configurable);
function K() {} K.prototype = 7;
print(Object.getPrototypeOf(Reflect.construct(C, [1], K)) === Object.prototype);
