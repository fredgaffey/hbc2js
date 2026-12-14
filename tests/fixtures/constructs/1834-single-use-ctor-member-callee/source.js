// single-use-inline P2: a constructor local holding a member read, called
// once, keeps `this === undefined` (the rung must emit `(0, o.m)()`).
var o = { m: function () { "use strict"; return this === undefined; } };
var seen = [];
class A {
  constructor() { var f = o.m; var r = f(); seen.push(r); this.ok = 1; }
  get() { return this.ok; }
}
new A();
print(seen.join(), new A().get());
