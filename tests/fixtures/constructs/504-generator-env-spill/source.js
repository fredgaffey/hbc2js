"use strict";
function* g(n) {
  let k = n * 10;
  const get = function () { return k; };
  yield get();
  k = k + 1;
  yield get();
  return k;
}
function* h(o) {
  const t = this;
  let total = 0;
  for (const x of o) {
    let y = x;
    const add = function () { total += y; return total; };
    yield add();
  }
  return t === undefined ? total : -1;
}
var it = g(3), r, seen = [];
while (!(r = it.next()).done) seen.push(r.value);
var it2 = h([1, 2, 3]), r2, seen2 = [];
while (!(r2 = it2.next()).done) seen2.push(r2.value);
print(seen.join(",") + " " + r.value + " " + seen2.join(",") + " " + r2.value);
