// Yields in an inner try, in the outer try after it, and in a sibling try:
// the step closure's dispatcher sits in every region, suspend sites sit in a
// subset. Expected: a throw at, or after, each yield reaches only the catch
// of the region the source put it in (outer for the second yield, never the
// inner one), whether it is thrown by the body or delivered by .throw().
function* nest(fail) {
  var log = [];
  try {
    try { log.push(yield 0); if (fail === 0) throw new Error("a"); } catch (e) { log.push("i" + e.message); }
    log.push(yield 1);
    if (fail === 1) throw new Error("b");
  } catch (e) { log.push("o" + e.message); }
  try { log.push(yield 2); if (fail === 2) throw new Error("c"); } catch (e) { log.push("s" + e.message); }
  return log.join(",");
}
function run(fail, poison) {
  var g = nest(fail);
  var r = g.next();
  var k = 0;
  while (!r.done) {
    k++;
    r = k === poison ? g.throw(new Error("p" + k)) : g.next(k * 3);
  }
  return r.value;
}
for (var f = -1; f < 3; f++) for (var p = -1; p < 4; p++) print(f + "/" + p + ":" + run(f, p));
