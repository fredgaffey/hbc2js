// review-fix1804 coverage gap: a class-field class WITH methods and statics,
// created in a constructor hermesc inlines into its `new C()` caller; each
// construction must make a fresh class whose members still work.
var n = 0;
class C {
  k = class {
    static s = ++n;
    m() { return "m" + n; }
    static t() { return "t"; }
  };
}
var a = new C(), b = new C();
print(a.k === b.k, a.k.name, a.k.s, b.k.s, new a.k().m(), b.k.t(), a.k.prototype.m === b.k.prototype.m);
