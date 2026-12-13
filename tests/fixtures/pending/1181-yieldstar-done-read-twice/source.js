// yieldstar-1214: `yield*` must read the delegate's iterator-result `done`
// property once. At v98/v99 the lowered shell (`function* f(){ return yield*
// __hbc_makeGeneratorLowered(body) }`) reads it in the lowered body and the
// native `yield*` reads it again, so a `done` getter runs twice. Fix: spec 37
// step 5 (gen-lowered rebuilds `yield*` natively).
var n = 0;
var it = {
  [Symbol.iterator]() { return this; },
  next() {
    var r = {};
    Object.defineProperty(r, "done", { get() { n++; return false; } });
    r.value = 1;
    return r;
  }
};
function* g() { yield* it; }
var o = g();
o.next();
print("done reads: " + n);
