// single-use-inline C3: a throwing getter carried by a constructor local
// throws at the same point (after the same effects).
var log = [];
var o = { get g() { log.push("get"); throw new Error("boom"); } };
class E {
  constructor() { log.push("a"); var v = o.g; var w = 2; log.push("b"); this.v = v + w; }
  m() { return this.v; }
}
try { new E(); } catch (e) { log.push(e.message); }
print(log.join());
