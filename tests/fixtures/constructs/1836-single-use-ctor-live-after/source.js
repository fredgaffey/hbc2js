// single-use-inline N13: a value read again on the normal path is never
// folded (exception-only liveness is no deadness proof).
var log = [];
var n = 0;
var o = { get g() { n++; return "v" + n; } };
class C {
  constructor(c) { var v = o.g; log.push(v); if (c) log.push(v); }
  m() { return log.length; }
}
new C(true);
new C(false);
print(log.join(), n);
