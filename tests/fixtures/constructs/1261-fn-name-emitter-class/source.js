// Functions whose source name spells one of the decompiler's own emitted
// name classes: a register (r0, r3_1), a label (L2), an env slot (_e1_0),
// a catch binding (_exc0), a dispatch variable (__state0), a scratch name
// (__x, __proto__x), an env view (_v1). Their `.name` is the source name;
// the decompiled output must keep it. (`_fnN` itself stays `_fnN`-printed by
// design -- the split module scans printed text for it -- so it is not here.)
function r0() { return "a"; }
function L2() { return "b"; }
var o = {
  r3_1: function () { return 1; },
  _e1_0: function () { return 2; },
  __x: function () { return 3; },
  __proto__x: () => 4,
  _exc0: function () { return 5; },
  __state0: function () { return 6; },
  _v1: function () { return 7; }
};
print(r0.name, r0(), L2.name, L2());
print(o.r3_1.name, o.r3_1(), o._e1_0.name, o._e1_0(), o.__x.name, o.__x(), o.__proto__x.name, o.__proto__x());
print(o._exc0.name, o._exc0(), o.__state0.name, o.__state0(), o._v1.name, o._v1());
var g = function _e2_3() { return "e"; };
print(g.name, g());
