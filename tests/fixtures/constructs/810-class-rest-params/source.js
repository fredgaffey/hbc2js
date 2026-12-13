// Rest parameters on class members: a base constructor storing its rest
// array, a derived constructor forwarding it to super, a method with a
// declared param before the rest, and a static method.
class Base {
  constructor(...parts) {
    this.parts = parts;
  }
  describe() {
    return this.parts.join('|');
  }
}

class Derived extends Base {
  constructor(...args) {
    super(...args);
  }
  tagged(prefix, ...items) {
    return prefix + ':' + items.join(',') + ':' + this.describe();
  }
  static collect(...xs) {
    return xs.length + '/' + xs.join('+');
  }
}

const d = new Derived(1, 2, 3);
print(d.describe());
print(d.tagged('t', 'a', 'b'));
print(Derived.collect(7, 8, 9, 10));
print(new Derived().describe() === '');
