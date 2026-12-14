// single-use-inline N2: a getter read is never moved past a call.
var log = [];
var o = { get g() { log.push("get"); return 1; } };
function side() { log.push("side"); }
class D {
  constructor() { var v = o.g; side(); this.v = v; }
  m() { return this.v; }
}
print(new D().m(), log.join());
