// public-fields review F1: a user-written call that prints exactly like
// ctor-this's seeded define is NOT a seed. Lifting it into `a = 1;` would
// drop two calls and define `a`: the VM prints "1 false", a wrong lift
// "0 true".
function make(Object) {
  return class { constructor() { Object.defineProperties(this, Object.getOwnPropertyDescriptors({ a: 1 })); } m() { return 0; } };
}
var calls = 0;
var Fake = { defineProperties(o, d) { calls++; }, getOwnPropertyDescriptors(x) { return {}; } };
var o = new (make(Fake))();
print(calls, "a" in o);
var real = Object.defineProperties;
Object.defineProperties = function (t, d) { calls++; return t; };
class G { constructor() { Object.defineProperties(this, Object.getOwnPropertyDescriptors({ a: 1 })); } m() { return 0; } }
var g = new G();
Object.defineProperties = real;
print(calls, "a" in g);
// review F3: a seeded class nested in a seeded class's method.
class A { a = 1; make() { return class B { b = 2; m() { return this.b; } }; } }
var b = new (new A().make())();
print(new A().a, b.b, Object.keys(b).join());
