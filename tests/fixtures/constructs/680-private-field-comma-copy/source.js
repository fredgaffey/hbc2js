// A private field read on the right of `??`. hermesc loads the private-name
// symbol from its environment slot into a register only on the branch that
// needs it, so the decompiled read is a comma expression,
// `get ?? (r2 = _e0_1, __hbc_privGet(r3, r2))`: a register copy of the symbol
// that is not a statement of its own. private-fields must fold `#fallback`
// there (spec 24 section 1.7, def-use for the copy register), not treat the
// copy as an escape of the name.
class Cache {
  #fallback;
  #store = new Map();
  constructor(fallback) {
    this.#fallback = fallback;
  }
  put(k, v) {
    this.#store.set(k, v);
    return this;
  }
  lookup(k) {
    return this.#store.get(k) ?? this.#fallback;
  }
}
const c = new Cache('none').put('a', 1).put('b', 0);
print('lookup:', c.lookup('a'), c.lookup('b'), c.lookup('z'));
print('again:', new Cache(42).lookup('q'), typeof c, c instanceof Cache);
