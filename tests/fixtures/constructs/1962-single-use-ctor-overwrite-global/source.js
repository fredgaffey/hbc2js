// single-use-inline B1 (global value): `r = note; r = r(1)(2)` merges into
// one store of `note(1)(2)`; the global `note` itself is never assigned.
var log = [];
function note(v) { log.push(v); return function (w) { return [v, w]; }; }
class D {
  constructor() { this.a = note(1)(2); this.b = note(3)(4); }
}
print(JSON.stringify(new D()), typeof note, log.join());
