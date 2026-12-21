// public-fields: an initialiser through a constructor register (rule L3),
// 1803 with a method.
var ns = { X: class X { constructor() { this.size = 3; } } };
class P {
  e = new ns.X();
  constructor() { this.now = 5; }
  total() { return this.e.size + this.now; }
}
var p = new P();
print(p.e.size, p.now, Object.keys(p).join(), p.total());
