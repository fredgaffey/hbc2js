// 920: round-trip residual (ROUNDTRIP-RESIDUAL-1213 cause A). hermesc lowers
// `x++` / `++x` / `x--` on a value of unknown type to `Inc`/`Dec` (ToNumeric
// then +-1). The decompiler printed `x = typeof x === "bigint" ? x + 1n : +x
// + 1`, which recompiles to a typeof test, a branch and two constants
// (`1n`, "bigint") the original never had. BigInt and string operands pin
// the ToNumeric semantics.
(function () {
  'use strict';
  function bump(o) { var x = o.v; x++; return x; }
  function pre(o) { var x = o.v; return ++x; }
  function down(o) { var x = o.v; x--; return x; }
  // escape, so hermesc -O does not inline them into the caller
  globalThis.f920 = [bump, pre, down];
  var show = function (v) { return typeof v + ':' + String(v); };
  print('num', show(bump({ v: 1 })), show(pre({ v: '4' })), show(down({ v: 10 })));
  print('big', show(bump({ v: 1n })), show(pre({ v: 4n })), show(down({ v: 10n })));
  print('nan', show(bump({ v: 'a' })), show(down({ v: undefined })));
})();
