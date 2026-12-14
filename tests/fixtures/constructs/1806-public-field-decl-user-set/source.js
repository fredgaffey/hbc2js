// public-fields: a user [[Set]] store is never lifted, and a non-seed key's
// setter still runs (rule L2).
class B { set b(v) { print("setter b", v); } }
class C {
  a = 1;
  constructor() { this.a = 2; this.b = 3; }
  set b(v) { print("setter b", v); }
}
var c = new C();
print(c.a, Object.keys(c).join());
