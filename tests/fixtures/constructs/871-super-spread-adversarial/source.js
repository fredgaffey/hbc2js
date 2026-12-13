// review-1213: adversarial probes for the spread super-call rebuild (merge af224555):
// argument side effects around the spread run, an iterator that mutates a local read
// by a later argument, new F(...xs) beside super, arguments spread, conditional super.
class A { constructor(...a) { this.a = a; } }
class B extends A {
  constructor(x, xs) { let y = 0; let z; super((y = 5, y), ...xs); z = y; this.z = z; this.x = x; }
}
const b = new B(1, [2, 3]); print(JSON.stringify(b));
class C extends A { constructor(xs) { let n = 0; const it = { [Symbol.iterator]() { let i = 0; return { next() { n++; return i < 2 ? { value: i++, done: false } : { value: undefined, done: true }; } }; } }; super(n, ...it, n); this.n = n; } }
print(JSON.stringify(new C()));
function F(...a) { this.a = a; }
class D extends A { constructor(xs) { const o = new F(...xs); super(...xs); this.o = o; } }
print(JSON.stringify(new D([7, 8])));
class E extends A { constructor() { super(); } }
class G extends E { constructor(p, ...r) { super(...r, p); } }
print(JSON.stringify(new G(1, 2, 3)), Object.getOwnPropertyNames(G.prototype).length);
class Bb extends A { constructor() { super(...arguments, 9); } }
print(JSON.stringify(new Bb(1, 2)));
class Cb extends A { constructor(x = 1, ...r) { const s = r.length; super(x, ...r, s); } }
print(JSON.stringify(new Cb()), JSON.stringify(new Cb(5, 6)));
class Db extends A { constructor(xs) { let k = 1; const g = () => k; super(k, ...xs.map((v) => (k += v)), g()); this.k = k; } }
print(JSON.stringify(new Db([1, 2])));
class Eb extends A { constructor(xs) { let r = xs; if (r.length) super(...r); else super(0); } }
print(JSON.stringify(new Eb([3])), JSON.stringify(new Eb([])));
class Gb extends A { constructor(o) { const t = o.v; super(...[t, o.w], ...o.z); } }
print(JSON.stringify(new Gb({ v: 1, w: 2, z: [3] })));
