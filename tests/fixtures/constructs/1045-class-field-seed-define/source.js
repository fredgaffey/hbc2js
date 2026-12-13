// hunt9-1214: a base class with public field initialisers allocates its
// receiver seeded with the field buffer (NewObjectWithBufferAndParent over
// new.target.prototype). The VM DEFINES the seeded keys: an inherited setter
// for a field name never runs, a getter-only accessor never throws. A
// new.target whose `prototype` is a primitive gives Object.prototype, a
// function prototype is used as is.
class C {
  a = 1;
  b = 2;
  constructor(x) { this.x = x; }
  set a(v) { print("setter a", v); }
  get b() { return 99; }
}
var c = new C(5);
print(Object.getPrototypeOf(c) === C.prototype, c.a, c.b, c.x);
function K() {}
K.prototype = 7;
var r = Reflect.construct(C, [6], K);
print(Object.getPrototypeOf(r) === Object.prototype, r.a, r.b, r.x);
function H() {}
H.htag = 'htag';
function G() {}
G.prototype = H;
var r2 = Reflect.construct(C, [4], G);
print(Object.getPrototypeOf(r2) === H, r2.htag, r2.a, r2.b);
class D extends C {
  set x(v) { print("setter x", v); }
}
var d = new D(8);
print(Object.getPrototypeOf(d) === D.prototype, d.a, d.b, d.x);
