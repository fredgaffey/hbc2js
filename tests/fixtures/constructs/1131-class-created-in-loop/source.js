// gen2-1214 (random class/closure generator, seed 24 cls): a class
// declaration inside a loop body creates a NEW constructor every iteration
// (`CreateBaseClass`/`CreateDerivedClass` in a CFG cycle). The emitter hoisted
// the constructor to one function declaration per activation, so every
// iteration got the same class object: the static field written by the last
// iteration showed through all of them (`4,4,4,true` instead of `0,2,4,false`).
"use strict";
class Base { who() { return "B"; } }
function bases() {
  var cs = [];
  for (var i = 0; i < 3; i++) {
    class K { static s = i * 2; }
    cs.push(K);
  }
  return cs.map(function (K) { return K.s; }).join() + "," + (cs[0] === cs[1]);
}
function derived() {
  var cs = [];
  var n = 0;
  while (n < 3) {
    class D extends Base { static t = n; who() { return super.who() + "D"; } }
    cs.push(D);
    n++;
  }
  return cs.map(function (D) { return D.t + new D().who(); }).join() + "," + (cs[1] === cs[2]) + "," + (Object.getPrototypeOf(cs[0]) === Base);
}
function once(flag) {
  class Q { static v = flag; }
  return Q.v;
}
var out = bases() + ";" + derived() + ";" + once(7) + "," + once(8);
(typeof print === "function" ? print : console.log)(out);
