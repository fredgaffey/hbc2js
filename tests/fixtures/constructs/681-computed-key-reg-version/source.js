// A Metro-style module factory: the register holding `exports` is reused
// for a required module whose members are read as computed object-literal
// keys (Babel's `{ [State.UNDETERMINED]: ..., [State.BEGAN]: ... }`). The
// object-literal pass folds the keys into the literal; register splitting
// must rename the register inside a computed key to the version live there
// (the module), not leave it naming the earlier `exports` value (corpus a21:
// `Cannot read property 'UNDETERMINED' of undefined` at boot).
function mod(g, r, a3, a4, m, exports, deps) {
  Object.defineProperty(exports, "__esModule", { value: true });
  exports["default"] = function createHandler() { return 1; };
  var _s = r(deps[10]);
  var _t = r(deps[11]);
  var UIManager = _t.UIManager;
  UIManager.foo = 1;
  var map = { [_s.State.UNDETERMINED]: undefined, [_s.State.BEGAN]: "onBegan", [_s.State.FAILED]: "onFailed", [_s.State.CANCELLED]: "onCancelled" };
  var ACTIVE = _s.State.ACTIVE;
  print(JSON.stringify(map), ACTIVE);
}
var exp = {};
mod(globalThis, function (i) { return { State: { UNDETERMINED: 0, BEGAN: 2, FAILED: 1, CANCELLED: 3, ACTIVE: 4 }, UIManager: {} }; }, 0, 0, {}, exp, [0,1,2,3,4,5,6,7,8,9,10,11]);
