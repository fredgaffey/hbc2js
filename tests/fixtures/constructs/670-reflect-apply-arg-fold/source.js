// A call result passed straight into another method call: the emitter writes
// both as `Reflect.apply(...)`, and the inner result's temp folds into the
// outer argument list (exprpre-1130). The outer callee and receiver are read
// before the inner call, and a throwing inner call must not run the outer.
var log = [];
var o = {
  tag: "o:",
  m: function (a, b) { log.push("m"); return this.tag + a + "," + b; },
  get g() { log.push("g"); return this; },
};
function show(x, y) { return o.m(String(x), y); }
function nested(x) { return o.m(o.m(x, 1), o.g.m(x, 2)); }
function boom() { log.push("boom"); throw "b"; }
function guarded() { try { return o.g.m(boom(), 3); } catch (e) { return "caught " + e; } }
print(show(1, 2), nested("q"), guarded(), log.join());
