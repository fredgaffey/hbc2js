// single-use-inline B1 (dead variant): `x = b; x = x.x;` with `x` never read
// again. Folding `b` into the overwrite must keep the store target `x`;
// rewriting the target too would turn it into `b = b.x` and change this.c.
var o = { a: { x: 7 } };
class D {
  constructor(p) { var b = p.a; var x = b; x = x.x; this.c = b; }
  m() { return this.c; }
}
print(JSON.stringify(new D(o).m()));
