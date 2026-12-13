// privwm-1213 (docs/BUGS.md 2026-11-10 review-1110 iife/private row): a
// private name is not a property. `#x in proxy` is false and `proxy.#x`
// throws a TypeError without running any trap; the symbol lowering answered
// true and routed reads/writes through the proxy's get/set traps.
var log = [];
function traps(target) {
  return new Proxy(target, {
    get: function (t, k, r) { log.push('get'); return Reflect.get(t, k, r); },
    set: function (t, k, v, r) { log.push('set'); return Reflect.set(t, k, v, r); },
    has: function (t, k) { log.push('has'); return Reflect.has(t, k); },
    getOwnPropertyDescriptor: function (t, k) { log.push('gopd'); return Reflect.getOwnPropertyDescriptor(t, k); },
    defineProperty: function (t, k, d) { log.push('define'); return Reflect.defineProperty(t, k, d); },
  });
}
class P {
  #x = 1;
  #m() { return 'm'; }
  get #g() { return this.#x * 10; }
  static has(o) { return #x in o; }
  static hasM(o) { return #m in o; }
  static get(o) { return o.#x; }
  static set(o, v) { o.#x = v; return o.#x; }
  static call(o) { return o.#m(); }
  static getter(o) { return o.#g; }
}
function attempt(label, f) {
  log.length = 0;
  try { print(label, 'ok', f(), log.join()); } catch (e) { print(label, 'threw', e instanceof TypeError, log.join()); }
}
var p = new P();
var px = traps(p);
attempt('in:', function () { return P.has(px); });
attempt('in method:', function () { return P.hasM(px); });
attempt('get:', function () { return P.get(px); });
attempt('set:', function () { return P.set(px, 5); });
attempt('call:', function () { return P.call(px); });
attempt('getter:', function () { return P.getter(px); });
attempt('target intact:', function () { return P.get(p) + ',' + P.getter(p) + ',' + P.call(p); });
