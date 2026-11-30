// hermesc passes a junk receiver (`LoadConstZero`) when it calls a closure
// it knows never reads `this`: here `helper` and `twice` live in env slots
// (captured by `inner`) and are called from there. Decompiled, the call must
// be a plain `helper(y)` call, not `Reflect.apply(helper, 0, [y])`.
// `receiver` reads `this` and is called through a slot too: its call keeps
// whatever receiver hermesc gives it.
"use strict";
function outer(x) {
  function helper(a) {
    let t = 0;
    for (let i = 0; i < a; i++) t += i % 3 === 0 ? x : i;
    return a > 50 ? helper(a - 50) + t : t;
  }
  const twice = (a) => {
    let s = "";
    for (let i = 0; i < a; i++) s += helper(i) + ",";
    return s;
  };
  function receiver(n) {
    let s = this === undefined ? "none" : typeof this;
    for (let i = 0; i < n; i++) s += i;
    return s;
  }
  return function inner(y) {
    return helper(y) + "|" + twice(y) + "|" + receiver(y) + "|" + helper(y + 1);
  };
}
var f = outer(10);
print(f(4));
print(f(7));
