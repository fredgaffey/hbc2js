// single-use-inline B2: `v = o?.a; v.c` must keep throwing when `o` is
// null; folding into `o?.a.c` would extend the optional chain.
var log = [];
class D {
  constructor(o) { var v = o?.a; this.c = v.c; }
}
log.push(new D({ a: { c: 1 } }).c);
try { new D(null); log.push("no throw"); } catch (e) { log.push(e instanceof TypeError); }
print(log.join());
