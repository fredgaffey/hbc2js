// A derived class defined inside a helper function rather than at module
// level, so the frame that defines the class does not construct it: the
// helper returns the class and the caller does `new`. docs/BUGS.md row
// 2026-09-08 saw this shape decompile as `class B extends r1` with `let r1;`
// never assigned -- the superclass binding was lost. Two variants: a plain
// derived class, and one carrying a private field (the shape it was found on).
// NOTE: classes are only supported by v98/v99 among the hermesc versions
// this project fetches -- see versions.txt.
class Base {
  constructor(a) {
    this.base = a;
  }
  hello() {
    return 'base:' + this.base;
  }
}

function makePlain(Super) {
  class Plain extends Super {
    constructor(a) {
      super(a);
      this.y = a + 1;
    }
  }
  return Plain;
}

function makePrivate() {
  class Priv extends Base {
    #x = 3;
    get x() {
      return this.#x;
    }
  }
  return Priv;
}

const P = makePlain(Base);
const p = new P(4);
print('plain:', p.base, p.y, p.hello(), p instanceof Base);
const Q = makePrivate();
const q = new Q(5);
print('private:', q.base, q.x, q.hello(), q instanceof Base);
