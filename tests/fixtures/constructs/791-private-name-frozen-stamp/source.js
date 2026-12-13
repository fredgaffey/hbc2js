// privwm-1213 (docs/BUGS.md 2026-11-10 review-1110 iife/private row): a base
// constructor that returns a frozen (or sealed, or non-extensible) object
// still gets the derived class's private fields and methods stamped on it --
// private names are not properties, so extensibility does not apply. The
// symbol lowering's Object.defineProperty threw a TypeError.
class Base { constructor(o) { return o; } }
class Stamp extends Base {
  #x = 'x';
  #m() { return 'm' + this.#x; }
  constructor(o) { super(o); }
  static read(o) { return o.#x + ',' + o.#m(); }
  static write(o, v) { o.#x = v; return o.#x; }
  static has(o) { return #x in o; }
}
function attempt(label, f) {
  try { print(label, 'ok', f()); } catch (e) { print(label, 'threw', e instanceof TypeError); }
}
var frozen = Object.freeze({ k: 1 });
var sealed = Object.seal({ k: 2 });
var closed = Object.preventExtensions({ k: 3 });
attempt('frozen:', function () { new Stamp(frozen); return Stamp.read(frozen); });
attempt('frozen write:', function () { return Stamp.write(frozen, 'y'); });
attempt('still frozen:', function () { return Object.isFrozen(frozen) + ',' + Object.keys(frozen); });
attempt('sealed:', function () { new Stamp(sealed); return Stamp.read(sealed) + ',' + Object.isSealed(sealed); });
attempt('non-extensible:', function () { new Stamp(closed); return Stamp.has(closed) + ',' + Object.isExtensible(closed); });
attempt('fresh:', function () { return Stamp.has(Object.freeze({})); });
