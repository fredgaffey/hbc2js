// Spec 24 section 12: several BASE classes in one frame, so private-fields
// must pick the class that owns each private name instead of folding only a
// frame that holds exactly one class. `Plain` is constructor-only and `Tools`
// is static-only (hermesc reuses one register for its constructor and
// prototype, and the static is installed with defineProperty on the
// constructor). `Counter` and `Box` each own one private name, and `Box`
// also has a private method (a brand).
// NOTE: classes are only supported by v98/v99 among the hermesc versions
// this project fetches -- see versions.txt.
class Plain {
  constructor(v) {
    this.v = v;
  }
}

class Counter {
  #n = 0;
  inc() {
    this.#n++;
    return this.#n;
  }
}

class Tools {
  static twice(x) {
    return x * 2;
  }
}

class Box {
  #v;
  constructor(v) {
    this.#v = v;
  }
  #peek() {
    return this.#v;
  }
  get v() {
    return this.#peek();
  }
}

const p = new Plain(3);
const c = new Counter();
c.inc();
print('plain:', p.v, p instanceof Plain);
print('counter:', c.inc());
print('tools:', Tools.twice(21), typeof Tools, Object.keys(Tools).length);
new Tools();
print('box:', new Box(9).v, Object.getOwnPropertyNames(new Box(1)).length);
