// single-use-inline B4: two `x + 1` values computed in order a, b; folding
// the first past the second would swap the two valueOf calls.
var log = [];
var a = { valueOf() { log.push("a"); return 1; } };
var b = { valueOf() { log.push("b"); return 2; } };
class D {
  constructor(p, q) { var x = p + 1; var y = q + 1; this.f = x; this.g = y; this.h = y; }
}
var d = new D(a, b);
print(d.f, d.g, d.h, log.join());
