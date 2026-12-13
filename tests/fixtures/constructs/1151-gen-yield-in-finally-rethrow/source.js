// gen4-1214 (combined random programs, seed 232): a generator whose `finally`
// yields. On the throw path hermesc catches the exception into a register,
// runs the finally body, suspends at the yield, and rethrows that register
// only after resuming. At HBC 84-96 the resume arrives through the
// generator's resume switch, not a CFG edge, so try-shape's "catch register
// live after the handler" walk never saw the rethrow, printed `catch { }`, and
// the generator rethrew a stale register instead of the exception.
"use strict";
var L = [];
function t(i, v) { L.push(i); if (i % 2 === 0) throw "T" + i; return v; }
function* G(a) {
  var r = [];
  try {
    r.push(((...xs) => xs.length)(!a, ...[!a, t(8, 2)], 1));
  } finally {
    r.push("fin");
    a = yield 1;
  }
  return r.join();
}
function* H(a) {
  try {
    a = t(a, a + 1);
  } finally {
    L.push("f" + a);
    yield a;
    L.push("g");
  }
  return a;
}
function run(it) {
  var s = [];
  try {
    for (var z = 0; z < 4; z++) { var st = it.next(z); s.push(st.value); if (st.done) break; }
  } catch (e) {
    s.push("E" + e);
  }
  return s.join();
}
print(run(G(1)), run(H(1)), run(H(2)), L.join());
