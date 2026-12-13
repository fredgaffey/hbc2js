// gen4-1214 (combined random programs, seed 220 / seed 214): a for-in inside a
// generator whose structurer shape nests the loop in the "still enumerable"
// arm of its setup guard (`block bS; if bS { break } else { loop }`). The
// emitter printed the setup block twice -- once whole as the guard's leaf
// sibling, once trimmed in front of the `for…in` -- so the object literal
// (and its calls) ran twice and the second copy could write into a register
// the first had already reused. HBC 84/94/96 (generator state machines).
"use strict";
var L = [];
function f(i, v) { L.push(i); return v; }
function* G(a, b = f(0, a)) {
  var r = [];
  for (var k in { p: a, w: f(1, a) }) {
    r.push(k);
  }
  return r.join() + b;
}
function* H(a, o) {
  var r = [];
  try {
    for (var k in { p: a, q: f(2, a), w: o.r ? f(3, a) : null }) {
      r.push("in", k);
      if (!a) continue;
      a = f(4, a + 1);
    }
  } catch (e) {
    r.push("c", e);
  } finally {
    r.push("F");
  }
  return r.join() + ";" + a;
}
print(G(1).next().value, H(0, { r: 1 }).next().value, H(1, {}).next().value, L.join());
