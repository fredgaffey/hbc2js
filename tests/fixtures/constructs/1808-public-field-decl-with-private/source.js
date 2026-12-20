// public-fields: a private install stops the prefix; evaluation order kept.
var log = [];
function note(t, v) { log.push(t); return v; }
class C {
  a = note("a", 1);
  #p = note("p", 2);
  b = note("b", 3);
  get p() { return this.#p; }
}
var c = new C();
print(log.join(), c.a, c.p, c.b, Object.keys(c).join());
