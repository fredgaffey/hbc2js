// Generator continuations where a register is written on only some paths
// after a resume, then read (spec 25 R-Y9): the forced-return register may be
// reused for such a value only if it is defined on every path to the read.
function* maybe(c) {
  var y;
  var x = yield 1;
  if (c) y = x + 1;
  return [y, x];
}
function* tryWrite(f) {
  var x = yield 1;
  var r;
  try { r = f(x); } catch (e) { return ["caught", r, x]; }
  return ["ok", r];
}
function* loopWrite(n) {
  var x = yield 0;
  var last;
  for (var i = 0; i < n; i++) last = x + i;
  return last;
}
function* phi(c) {
  var x = yield 1;
  var z = c ? x : false;
  return z;
}
function* shortCircuit(a) {
  var x = yield 1;
  var b = a && x;
  return b;
}
function show(g, v) { var o = g.next(); var p = g.next(v); print(JSON.stringify([o, p])); }
show(maybe(true), 5); show(maybe(false), 5); print(JSON.stringify(maybe(0).return(4)));
show(tryWrite(function (x) { return x * 2; }), 3); show(tryWrite(function () { throw 1; }), 3);
show(loopWrite(3), 10); show(loopWrite(0), 10);
show(phi(true), 7); show(phi(false), 7); show(shortCircuit(0), 2); show(shortCircuit(1), 2);
