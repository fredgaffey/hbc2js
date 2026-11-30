// A generator with three sibling try/catch regions, each around a yield.
// hermesc lowers it to one state machine; the decompiler guards each region's
// handler on __pc and nests them, so each suspend site sits one try shallower
// than the code its arm resumes into. Expected: every catch sees only its own
// region's throws, including a .throw() delivered at that region's yield.
function* steps(fail) {
  var log = [];
  try { log.push(yield 0); if (fail === 0) throw new Error("f0"); } catch (e) { log.push("c" + e.message); }
  try { log.push(yield 1); if (fail === 1) throw new Error("f1"); } catch (e) { log.push("c" + e.message); }
  try { log.push(yield 2); if (fail === 2) throw new Error("f2"); } catch (e) { log.push("c" + e.message); }
  return log.join(",");
}
function run(fail, poison) {
  var g = steps(fail);
  var r = g.next();
  var k = 0;
  while (!r.done) {
    k++;
    r = k === poison ? g.throw(new Error("p" + k)) : g.next(k * 3);
  }
  return r.value;
}
print(run(-1, -1));
print(run(1, 3));
print(run(2, 1));
print(run(0, 4));
print(run(-1, 2));
