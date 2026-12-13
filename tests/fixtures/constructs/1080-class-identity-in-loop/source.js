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
// the superclass register is also the destination (`CreateDerivedClass r11,
// r10, r9, r11`, fixture 89's shape) inside a loop: the inlined constructor
// must be evaluated once and linked to the superclass read before the write
function aliased(n) {
  var out = [];
  for (var i = 0; i < n; i++) {
    class A { constructor(a) { this.base = a; } who() { return "A" + this.base; } }
    class Arrow extends A { handle = () => this.base + 1; constructor(x) { super(x); this.w = x; } call() { return this.handle() + this.w; } }
    out.push(Arrow);
  }
  return out;
}
var cs = aliased(3);
print("aliased", cs[0] === cs[1], new cs[2](4).call(), new cs[0](1).who(), Object.getPrototypeOf(cs[0]) === Object.getPrototypeOf(cs[1]));
print("methods", methods(3));
print("statics", statics(3));
print("derived", derived(3));
print("twoSites", twoSites(true), twoSites(false));
