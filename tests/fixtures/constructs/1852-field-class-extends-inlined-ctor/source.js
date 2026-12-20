// review-fix1804 coverage gap: a class-field class with `extends`, created in
// a constructor hermesc inlines into its `new C()` caller.
class B {
  hi() { return "hi"; }
}
class C {
  k = class extends B {
    hi() { return super.hi() + "!"; }
  };
}
var a = new C(), b = new C();
var x = new a.k();
print(a.k === b.k, a.k.name, Object.getPrototypeOf(a.k) === B, x instanceof B, x.hi());
