// fix1150-1214: a for-in inside a v<=96 generator whose key register is also
// written elsewhere in the body. The frame factory declares the registers and
// the body runs in its `step` closure; printing the key as `for (let rN in …)`
// there made Hermes 84 (no ES6 block scoping by default) treat `rN` as one
// closure-wide binding, so every earlier write to `rN` threw a TDZ error. The
// default parameter keeps HBC 84 on the frame-factory (state machine) shape.
"use strict";
function* G(o, n = 3) {
  var t = n * 2;
  var s = "" + t;
  for (var k in o) {
    s += k + t;
  }
  yield s;
  var u = n + 1;
  for (var j in o) {
    u += j;
  }
  return u;
}
var g = G({ a: 1, b: 2 });
print(g.next().value, g.next().value);
