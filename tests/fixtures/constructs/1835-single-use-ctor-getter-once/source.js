// single-use-inline P3/P4: a getter read carried by a constructor local past
// an inert store runs exactly once.
var count = 0;
var o = { get g() { count++; return 7; } };
class B {
  v = null;
  constructor() { var x = o.g; var y = 1; this.v = x; this.w = y; }
  m() { return this.v + this.w; }
}
var b = new B();
print(count, b.m(), Object.keys(b).join());
