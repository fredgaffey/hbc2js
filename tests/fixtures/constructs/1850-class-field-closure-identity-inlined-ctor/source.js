// class-field closures created in an inlined constructor: every `new C()`
// makes fresh closures named after their keys (fixture 1804's narrower twin).
class C {
  f = function () {};
  k = class {};
}
var a = new C(), b = new C();
print(a.f === b.f, a.k === b.k, a.f.name, a.k.name, typeof new a.k());
