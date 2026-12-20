// ctor-this: a seeded base constructor inside a scope that binds `Object`
// (a parameter holding a fake). The fold must not print a global
// `Object.defineProperties(...)` call that the shadowing binding captures,
// and a user call through that binding must stay a call.
function make(Object) {
  return class {
    a = 1;
    constructor() { Object.defineProperties(this, Object.getOwnPropertyDescriptors({ b: 2 })); }
    m() { return this.a; }
  };
}
var calls = 0;
var Fake = { defineProperties(o, d) { calls++; }, getOwnPropertyDescriptors(x) { return {}; } };
var o = new (make(Fake))();
print(calls, "a" in o, "b" in o, o.m());
// A function declaration named `Object` in the defining scope is printed as a
// local of that name: the fold's `Object.defineProperties` would call it.
function make2() {
  function Object() {}
  Object.tag = "local";
  return class { a = 3; m() { return this.a + Object.tag; } };
}
var o2 = new (make2())();
print(o2.a, Object.keys(o2).join(), o2.m());
