// 970: closure-naming (spec 38 section 7, the slot-order obligation). The
// owner has three once-stored named closures `h`, `k`, `a` captured by a
// child, plus `v`, whose slot is stored twice (`v` replaces itself on its
// first call, the lazy-detection shape a compiled class helper uses). `v`'s
// slot is not renamed and keeps its hoisted `function v`; renaming the
// neighbours must not change the owner's recompile.
function owner(p, q, r) {
  "use strict";
  var base = q;
  var extra = r;
  function v() {
    var t = p > 0;
    v = function v() { return t; };
    return v();
  }
  function h(x) { return v() ? x + base : x - extra; }
  function k(x) { return x > 100 ? k(x - 100) : x * 2 + base; }
  function a(x) { return x - 3 + extra; }
  var out = [];
  out.push(function child(y) { return h(y) + k(y) + a(y); });
  return out[0];
}
print("owner:", owner(1, 10, 20)(5), owner(-1, 10, 20)(5));
