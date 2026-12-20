// public-fields: string and numeric keys print as field keys (M3), 1810
// with a method.
class C {
  "a-b" = 1; 0 = 2; prototype = 3; x = 4;
  keys() { return Object.keys(this).join(); }
}
var c = new C();
print(Object.keys(c).join(), c["a-b"], c[0], c.prototype, c.keys());
