// public-fields: placeholder stores lifted in declaration order.
var log = [];
function note(t, v) { log.push(t); return v; }
class C {
  first = note("first", 1);
  k = 2;
  second = note("second", 3);
  constructor() { log.push("ctor"); }
}
var c = new C();
print(log.join(), Object.keys(c).join(), c.first, c.k, c.second);
