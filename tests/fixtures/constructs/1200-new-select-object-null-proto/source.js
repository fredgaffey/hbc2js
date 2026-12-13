// huntg-1214 (fixture 1200): hermesc v99 inlines a local constructor into a
// `new` site and keeps the bare SelectObject, which the emitter lowered as
// `r instanceof Object ? r : this`. An object whose prototype chain does not
// reach Object.prototype (Object.create(null), or a `class extends null`
// instance) is still an object, so `new` must return it; `instanceof Object`
// said no and the decompile returned the fresh `this` instead.
"use strict";
function run() {
  var bare = Object.create(null);
  bare.tag = "bare";
  function Ret() { return bare; }
  var np = Object.create(null);
  np.kind = "nullproto";
  function Proto() { this.a = 1; }
  Proto.prototype = np;
  var r = new Ret();
  var p = new Proto();
  print("ret", r === bare, r.tag);
  print("proto", Object.getPrototypeOf(p) === np, p.kind, p.a);
  function Fn() { return function inner() { return "fn"; }; }
  var f = new Fn();
  print("fn", typeof f, f());
  function Prim() { return 7; }
  print("prim", typeof new Prim());
}
run();
