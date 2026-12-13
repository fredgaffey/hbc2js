// hunt8-1214 (fixture 1080): a class whose creation sits in a loop makes a
// fresh constructor (and prototype) every iteration. When class-recover could
// not raise it, the constructor was emitted as ONE hoisted function
// declaration (the CreateBaseClass/CreateDerivedClass site was not covered by
// the closure-identity rule), so every iteration shared one object and the
// static fields written per iteration overwrote each other.
"use strict";
function methods(n) {
  var out = [];
  for (var i = 0; i < n; i++) out.push(class { m() { return 1; } });
  return out[0] === out[1];
}
function statics(n) {
  var out = [];
  for (let j = 0; j < n; j++) { class K { static n = j; } out.push(K); }
  return out.map(function (C) { return C.n; }).join() + " " + (out[0] === out[2]);
}
function derived(n) {
  var out = [];
  while (n--) out.push(class extends Array {});
  return (out[0] === out[1]) + " " + (out[0].prototype === out[1].prototype);
}
function twoSites(flag) {
  var C;
  if (flag) C = class { static t = 1; }; else C = class { static t = 2; };
  return C.t;
}
print("methods", methods(3));
print("statics", statics(3));
print("derived", derived(3));
print("twoSites", twoSites(true), twoSites(false));
