// hunt2-1214: array-literal / object-literal hoisted a pure register store
// (`k = <lit>` evaluated AFTER a throwing element) above the whole literal
// run, i.e. above that element's call. On the normal path the order does not
// matter, but a catch/finally that reads the register sees the later value
// when the element throws. The hoist is only sound when nothing it crosses
// can throw, or the register is not live into any enclosing handler.
"use strict";
function fail(v) { const e = new Error("f"); e.v = v; throw e; }
function pk(a) { if (a % 3 === 2) fail(a); return a & 7; }
// array literal, catch reads k
function arr(x) {
  let k = 0, a;
  try { k = 1; a = [k++, pk(x), k++]; } catch (e) { return "k" + k; }
  return a.join() + k;
}
// object literal with computed keys, catch reads k
function obj(x) {
  let k = 0, o;
  try { o = { [k = "p"]: 1, q: pk(x), [k = "z"]: 2 }; } catch (e) { return "k" + k; }
  return Object.keys(o) + k;
}
// array literal in a loop, catch breaks out, k read after the loop
function loop(x) {
  let k = -1, a = [];
  for (let i = 0; i < 4; i++) {
    try { a = [i, pk(x + i), k = 10 + i]; } catch (e) { if (i > 0) break; }
  }
  return a.join() + "/" + k;
}
// finally reads k
function fin(x) {
  let k = 0, a = null;
  try { a = [k = 1, pk(x), k = 2]; } finally { print("fin", k); }
  return a.length + k;
}
function show(f, x) { try { print(f.name, f(x)); } catch (e) { print(f.name, "t", e.v); } }
for (const x of [0, 1, 2, 4, 5]) { show(arr, x); show(obj, x); show(loop, x); show(fin, x); }
