// public-fields: an arrow initialiser capturing `this` (rule L4 exception).
class Counter {
  count = 0;
  inc = () => { this.count++; return this.count; };
}
var k = new Counter();
var f = k.inc;
print(f(), f(), k.count);
