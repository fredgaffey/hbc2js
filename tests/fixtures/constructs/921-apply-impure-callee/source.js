// 921: round-trip residual (ROUNDTRIP-RESIDUAL-1213 cause B). A call whose
// callee is itself a call result (`g(a)(b)`, Metro's `r(d[1])(x)`) is
// `Call rD, rF, rUndef, rB`. The emitter's `Reflect.apply(g(a), undefined,
// [b])` was left unfused because call-shape R3a refuses a non-simple callee,
// so the recompile reads the global `Reflect`, builds an array and calls
// `apply`. The strict callee pins that `this` stays undefined.
(function () {
  'use strict';
  var log = [];
  function adder(a) { log.push('adder'); return function (b) { log.push('inner'); return [a + b, this === undefined]; }; }
  function run(g, a) { return g(a)(a + 1); }
  function viaArg(g, a, f) { return g(a)(f()); }
  globalThis.f921 = [run, viaArg];
  print('run', run(adder, 2).join(','), log.join(','));
  log.length = 0;
  print('viaArg', viaArg(adder, 3, function () { log.push('arg'); return 4; }).join(','), log.join(','));
})();
