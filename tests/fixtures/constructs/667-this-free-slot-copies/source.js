// hermesc (v98+) inlines `outer` at both call sites, so `helper` and `inner`
// are each created over two environments and decompiled as per-site copies.
// `walk` lives in the enclosing function's environment, an ancestor of both
// copies' chains, and every call to it passes a junk receiver. Every store
// into `walk`'s slot is still visible (the copies only rename the leaf
// environment), so the calls must decompile as plain `walk(...)` calls, not
// `Reflect.apply(walk, 0, [...])`.
(function () {
  "use strict";
  function walk(n, acc) {
    let s = 0;
    for (let i = 0; i < n; i++) s += i % 2 === 0 ? i : -acc;
    return n > 20 ? walk(n - 20, s) + s : s + acc;
  }
  function outer(x) {
    function helper(a) {
      let t = 0;
      for (let i = 0; i < a; i++) t += i % 3 === 0 ? x : walk(i, t);
      return a > 50 ? helper(a - 50) + t : t;
    }
    return function inner(y) {
      let acc = 0;
      for (let k = 0; k < y; k++) acc += walk(k, acc) + helper(k);
      return acc + "|" + walk(y, 1) + "|" + helper(y + 1);
    };
  }
  var f = outer(10);
  var g = outer(3);
  let total = 0;
  for (let i = 0; i < 3; i++) total += walk(i + 5, total);
  print(f(4), g(7), total, walk(30, 2));
})();
