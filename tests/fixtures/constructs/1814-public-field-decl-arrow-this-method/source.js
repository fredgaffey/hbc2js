// public-fields: an arrow initialiser capturing `this` (rule L4 exception),
// 1805 with a method.
class Counter {
  count = 0;
  inc = () => { this.count++; return this.count; };
  reset() { this.count = 0; return this; }
}
var k = new Counter();
var f = k.inc;
print(f(), f(), k.count, k.reset().count, f());
