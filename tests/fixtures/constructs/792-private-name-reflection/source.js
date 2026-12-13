// privwm-1213 (docs/BUGS.md 2026-11-10 review-1110 iife/private row):
// reflection never sees a private field or method brand. The symbol lowering
// listed them in getOwnPropertySymbols / Reflect.ownKeys, copied nothing
// through Object.assign (non-enumerable) but exposed them to a Proxy ownKeys
// trap and to Object.getOwnPropertyDescriptors.
class R {
  #a = 1;
  #b = 'two';
  #m() { return this.#a; }
  pub = 3;
  static peek(o) { return o.#a + ',' + o.#b + ',' + o.#m(); }
}
var r = new R();
print('symbols:', Object.getOwnPropertySymbols(r).length);
print('ownKeys:', Reflect.ownKeys(r).length, Reflect.ownKeys(r).map(String).join());
print('descriptors:', Object.keys(Object.getOwnPropertyDescriptors(r)).join(), Object.getOwnPropertySymbols(Object.getOwnPropertyDescriptors(r)).length);
var copy = Object.assign({}, r);
print('assign:', Reflect.ownKeys(copy).length);
var seen = [];
var px = new Proxy(r, { ownKeys: function (t) { var k = Reflect.ownKeys(t); seen.push(k.length); return k; } });
print('proxy keys:', Object.getOwnPropertyNames(px).length, Object.getOwnPropertySymbols(px).length, seen.join());
print('peek:', R.peek(r));
print('frozen r:', Object.isFrozen(Object.freeze(r)), R.peek(r), Object.getOwnPropertySymbols(r).length);
