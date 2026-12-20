// public-fields: placeholder stores lifted in declaration order (1801 with a
// method, so class-recover raises a `class` and the rung is exercised).
var log = [];
function note(t, v) { log.push(t); return v; }
class C {
  first = note("first", 1);
  k = 2;
  second = note("second", 3);
  constructor() { log.push("ctor"); }
  sum() { return this.first + this.k + this.second; }
}
var c = new C();
print(log.join(), Object.keys(c).join(), c.first, c.k, c.second, c.sum());
