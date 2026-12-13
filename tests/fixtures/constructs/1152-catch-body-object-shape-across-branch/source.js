// gen5-1214 (combined random programs, seed 272, function g0): an object
// literal inside a catch body with a short-circuit between its slot writes.
// From HBC 97 on hermesc builds it with NewObjectWithBuffer and fills the
// computed values with PutOwnBySlotIdx, which names the property only by slot.
// The shape analysis never seeded handler entries (exception edges are not
// CFG successors), so every block of the catch body after the first stayed
// "unreached" and the emitter stubbed the function with E_EMIT_UNSUPPORTED
// "slot 1 of r1 has no known object shape".
"use strict";
var L = [];
function t(i, v) { L.push(i); if (i % 2 === 0) throw "T" + i; return v; }
function g(a, o) {
  var r = [];
  try {
    r.push(t(2, a));
  } catch (e) {
    r.push("c", e);
    for (var k in { p: a, q: (t(5, a) && o.r), w: (!a || a) }) r.push(k);
    var x = { x: a, y: (a && t(7, a)), z: (o.r || 3) };
    r.push(x.x, x.y, x.z);
  }
  return r.join();
}
print(g(1, { r: 4 }), g(0, {}), L.join());
