// 922: round-trip residual (ROUNDTRIP-RESIDUAL-1213 cause E). Babel's
// `_isNativeReflectConstruct` shape: after a try, the function rebinds its
// own name to a closure and calls it. The closure was printed as a hoisted
// nested declaration, so the recompile creates it in the entry block
// instead of after the try (the `CreateClosure` moves to the prologue).
(function () {
  'use strict';
  var log = [];
  function probe() {
    try {
      var t = !Boolean.prototype.valueOf.call(Reflect.construct(Boolean, [], function () {}));
    } catch (e) {}
    log.push('probe');
    return (probe = function () { return !!t; })();
  }
  globalThis.f922 = [probe];
  print('probe', probe(), probe(), log.join(','));
})();
