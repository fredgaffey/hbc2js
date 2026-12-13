// huntg-1214 (fixture 1201): two classes with private names in one frame.
// hermesc creates P's `#x` name in a register and, after inline-new has
// rebuilt the inlined `new P()` that last read it, recycles that register for
// Q's `static #c` name. private-fields' fold of P's `#x` deleted EVERY
// `rN = __hbc_privName(...)` store to the register, so Q's `#c` name was
// never created and `new Q()` threw (TypeError reading `.has` of undefined).
"use strict";
function t(l, f) { try { print(l, f()); } catch (e) { print(l, "throws", e.constructor.name); } }
class P {
  #x = 1;
  #m() { return this.#x; }
  get #a() { return this.#x * 10; }
  set #a(v) { this.#x = v; }
  static #s = 3;
  static #sm() { return P.#s; }
  run() { this.#a = 4; return this.#m() + "," + this.#a; }
  has(o) { return #x in o; }
  hasM(o) { return #m in o; }
  static ss() { return P.#sm(); }
  get #ro() { return 1; }
  set #wo(v) {}
  other(o) { return o.#x; }
}
var p = new P();
t("run", () => p.run());
t("has", () => p.has(p) + "/" + p.has({}));
t("hasM", () => p.hasM(p) + "/" + p.hasM({}));
t("ss", () => P.ss());
t("other", () => p.other({}));
t("hasPrim", () => p.has(1));
class Q2 { static #c = 0; #id = ++Q2.#c; id() { return this.#id; } }
t("ids", () => new Q2().id() + new Q2().id());
