// 760: round-trip bucket `diff:CreateThis/GetById` (rtres-1213). hermesc
// lowers `new C(a)` to `GetById rP, C, "prototype"; CreateThis rT, rP, C;
// ... Construct; SelectObject`. The decompiler folded the triple into
// `new C(a)` but printed the prototype read on its own as well
// (`C.prototype;`), so the recompile read it twice. The read belongs to the
// `new`. The twin keeps an observable call between the read and the
// `Construct`, and the Proxy makes the read itself observable.
(function () {
  'use strict';
  var log = [];
  function Point(x, y) { this.x = x; this.y = y; }
  function make(C, a) { return new C(a, 2); }
  function viaGlobal(v) {
    return new Promise(function (res) { res(v); });
  }
  function withCall(C, f) { return new C(f(), 1); }
  // escape, so hermesc -O does not inline the three into the caller
  globalThis.ctors760 = [make, viaGlobal, withCall];
  var Traced = new Proxy(Point, {
    get: function (t, k) { log.push('get:' + String(k)); return t[k]; },
  });
  var p = make(Point, 1);
  print('make', p.x, p.y, p instanceof Point);
  var q = make(Traced, 5);
  print('traced', q.x, q.y, q instanceof Point, log.join(','));
  log.length = 0;
  var r = withCall(Traced, function () { log.push('arg'); return 7; });
  print('withCall', r.x, r.y, log.join(','));
  viaGlobal(3).then(function (v) { print('promise', v); });
})();
