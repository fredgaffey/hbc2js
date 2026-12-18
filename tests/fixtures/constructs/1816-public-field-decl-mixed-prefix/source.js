// public-fields: a lifted prefix, then a [[Set]] store of a seed key the
// user wrote in the constructor, then a store after an effect (not lifted).
var log = [];
function note(t, v) { log.push(t); return v; }
class C {
  a = note("a", 1);
  b = 2;
  c = note("c", 3);
  constructor(x) { this.b = x; log.push("ctor"); this.d = note("d", 4); }
  get all() { return [this.a, this.b, this.c, this.d].join("-"); }
}
var c = new C(9);
print(log.join(), Object.keys(c).join(), c.all, C.length);
