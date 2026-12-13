// gen1-1214 (random-program generator, seed 12 at v84/v94): a for-of body
// whose `continue` sits in its own try region, followed by a call that reads
// a hoisted constant register (`130`). expr-rebuild's dead-store scan saw the
// first in-body try come back `clear` (its handler breaks to a label whose
// continuation falls off the loop body) and stopped there, so the later read
// of the constant was hidden; the loop then turned that `clear` into
// "carry on" and credited a redefinition after the loop, deleting
// `r16 = 130` (f was called with `undefined` instead of 130).
"use strict";
var L = []; function f(i, v) { L.push(i); return v; }
function g(a, o) {
  var r = [];
  try {
    for (var x of [o.q, !a, !a]) { r.push(x); if (x && !a) continue; var t = f(129, a); a = f(130, 0); r.push(t); }
    if (f(131, a)) throw o.q;
  } catch (e) { r.push("c", e); a = ""; }
  for (var y of [f(132, a), o.r]) { r.push(y); for (var z of [f(134, 0), o.p]) r.push(z); }
  return r.join() + ";" + a;
}
console.log([g(1, { p: 2, q: null, r: 1 }), g(0, { p: 1, q: 2, r: 3 }), L.join()].join("|"));
