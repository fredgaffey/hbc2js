// 940: round-trip residual "register copy recompiles with a TDZ check"
// (tdzlet-1213). The decompiler declares register copies with `let`
// (`let r2 = Promise;`, `let r1 = this;`, `let r3 = a2;`). hermesc v84
// (HBC 84) guards every later read of a `let`/`const` binding with
// `ThrowIfEmpty`, so the recompile differs from the original even though
// no read can be in the binding's TDZ. v90+ elide the check.
(function () {
  'use strict';
  function viaGlobal(v) {
    return new Promise(function (res) { res(v); });
  }
  function Pair(x, y) { this.x = x; this.y = y; }
  function pick(f, a, b) { return a > b ? f(a) : f(b); }
  // escape, so hermesc does not inline them into the caller
  globalThis.fns940 = [viaGlobal, Pair, pick];
  var p = new Pair(1, 2);
  print('pair', p.x, p.y);
  print('pick', pick(function (n) { return n * 10; }, 3, 4), pick(String, 9, 2));
  viaGlobal(5).then(function (v) { print('promise', v); });
})();
