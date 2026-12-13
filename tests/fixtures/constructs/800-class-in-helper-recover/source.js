// Derived classes defined inside helper functions, so the frame that creates
// the class returns it rather than constructing it. The superclass comes from
// a parameter, from a local of the helper, and from a module-level binding.
// class-recover should raise each group to `class ... extends` (spec 24).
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

function makeFromParam(Super) {
  class FromParam extends Super {
    constructor(a) {
      super(a);
      this.y = a + 1;
    }
    m() {
      return 'param:' + this.y;
    }
  }
  return FromParam;
}

function makeFromLocal(flag) {
  const Super = flag ? Base : Object;
  class FromLocal extends Super {
    constructor(a) {
      super(a);
      this.z = a * 2;
    }
    m() {
      return 'local:' + this.z;
    }
  }
  return FromLocal;
}

function makeFromModule() {
  class FromModule extends Base {
    constructor(a) {
      super(a);
      this.w = a - 1;
    }
    m() {
      return 'module:' + this.w;
    }
    static tag() {
      return 'tagged';
    }
  }
  return FromModule;
}

function makeNoMethods(Super) {
  class Bare extends Super {
    constructor(a) {
      super(a);
      this.v = a;
    }
  }
  return Bare;
}

const P = makeFromParam(Base);
const p = new P(4);
print('param:', p.base, p.y, p.m(), p.hello(), p instanceof Base);
const L = makeFromLocal(true);
const l = new L(5);
print('local:', l.base, l.z, l.m(), l.hello(), l instanceof Base);
const M = makeFromModule();
const mm = new M(6);
print('module:', mm.base, mm.w, mm.m(), mm.hello(), M.tag(), mm instanceof Base);
const B = makeNoMethods(Base);
const b = new B(7);
print('bare:', b.base, b.v, b.hello(), b instanceof Base);
