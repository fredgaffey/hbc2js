// gen1-1214 (random-program generator, seed 4 at v96; this fixture fails at every version): an object pattern
// whose nested object property has its own default, `r: { p: z = .. } = {}`.
// Hermes lowers the outer `r` default into the SAME register as the source
// (`r1 = r1.r; if (r1 !== undefined) break; r1 = {};`) and then reads the
// nested `p` off that reused register. destructure's source-clobbered check
// only looked at top-level assignments, not at a defaulted block's guarded
// target, so it fused both levels into one flat pattern read off the outer
// object: `z` took `o.p` (`2,,2,1` instead of `2,,1,1`).
"use strict";
function id(i, v) { return v; }
function g(a, o) {
  var { p: x = a, q: y = undefined, r: { p: z = (a = id(10, -1)) } = {} } = o;
  return [x, y, z, a].join();
}
function h(o) {
  var { q: y = 4, r: { p: z = 5, q: w = 6 } = {} } = o;
  return [y, z, w].join();
}
console.log([g(1, { p: 2, q: null, r: { p: 1 } }), g(0, { p: 3, q: null }), h({ r: { p: 7 } }), h({ q: 1 })].join("|"));
