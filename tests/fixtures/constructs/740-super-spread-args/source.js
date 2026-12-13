// super-call R-SC7 (docs/BUGS.md row 2026-09-05): a derived constructor whose
// super call spreads its arguments. hermesc lowers `super(...x)` to
//   arr = [...x]; r = applyWithNewTarget(Object.getPrototypeOf(<class>), arr, undefined, new.target)
// (no Reflect.construct site at all), which `super-call` used to leave lowered.
// Each class below is one source shape:
//   * Rest   -- `constructor(...args) { super(...args); ... }`, the Babel/TS shape
//   * Args   -- `super(...arguments)`, the older transpiler shape
//   * Member -- a spread of an arbitrary expression (a getter read first)
//   * Mixed  -- `super(x, ...rest)`: hermesc builds the list with an
//               arraySpread run after a one-element literal (folded too)
// Each class also does something after super() so `this` is exercised.
var log = [];
class Base {
  constructor(a, b, c) {
    this.a = a;
    this.b = b;
    this.c = c;
  }
  sum() {
    return this.a + this.b + this.c;
  }
}
class Rest extends Base {
  constructor(...args) {
    super(...args);
    this.n = args.length;
  }
  show() {
    return 'rest:' + this.sum() + ':' + this.n;
  }
}
class Args extends Base {
  constructor() {
    super(...arguments);
    this.z = arguments.length;
  }
  show() {
    return 'args:' + this.sum() + ':' + this.z;
  }
}
class Member extends Base {
  constructor(o) {
    super(...o.list);
    this.tag = 'm';
  }
  show() {
    return 'member:' + this.sum() + ':' + this.tag;
  }
}
class Mixed extends Base {
  constructor(x, ...rest) {
    super(x, ...rest);
  }
  show() {
    return 'mixed:' + this.sum();
  }
}
var src = {
  get list() {
    log.push('get list');
    return {
      [Symbol.iterator]() {
        var i = 0;
        log.push('iterate');
        return { next() { i++; return i <= 3 ? { value: i * 10, done: false } : { value: undefined, done: true }; } };
      },
    };
  },
};
print(new Rest(1, 2, 3).show());
print(new Rest(1, 2).show());
print(new Args(4, 5, 6).show());
print(new Member(src).show(), log.join(','));
print(new Mixed(7, 8, 9).show());
try {
  new Member({ list: 5 });
} catch (e) {
  print('not iterable:', e instanceof TypeError);
}
print('instanceof:', new Rest(1, 1, 1) instanceof Base, new Args() instanceof Args);
