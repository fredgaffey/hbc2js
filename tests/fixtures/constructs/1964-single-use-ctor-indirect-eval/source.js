// single-use-inline B3: `var e = eval; e(s)` is an indirect eval (global
// scope); folding into `eval(s)` would make it direct.
var k = "global";
class D {
  constructor() { var k = "local"; var e = eval; this.r = e("typeof k + ':' + k"); this.k = k; }
}
var d = new D();
print(d.r, d.k);
