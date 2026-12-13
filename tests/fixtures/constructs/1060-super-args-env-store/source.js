// hunt2b-1214 (fixture 1060): super-call deleted the stores a derived
// constructor's super() arguments make to a captured outer variable
// (`_eD_S = r0`, an environment slot). It treated them like the dead register
// stores the super call consumed, because nothing in the constructor reads the
// slot; the enclosing function does. The outer `k` then never changed.
"use strict";
function fail(v) { const e = new Error("f"); e.v = v; throw e; }
function pk(a) { if (a % 3 === 2) fail(a); return a & 7; }
class B { constructor(a, b) { this.s = "" + a + b; } }
// stores inside the super() argument list, read after construction
function args(x) {
  let k = 0;
  class D extends B { constructor() { super((k = 1, pk(x)), (k = 2)); } }
  try { return new D().s + k; } catch (e) { return "k" + k; }
}
// a plain store before super(), read by the caller
function before(x) {
  let k = 0;
  class D extends B { constructor() { k = x + 10; super(pk(x), k); } }
  try { return new D().s + "/" + k; } catch (e) { return "k" + k; }
}
function show(f, x) { try { print(f.name, f(x)); } catch (e) { print(f.name, "t", e.v); } }
for (const x of [0, 1, 2, 4, 5]) { show(args, x); show(before, x); }
