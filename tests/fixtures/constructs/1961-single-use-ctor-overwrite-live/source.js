// single-use-inline B1 (live variant): `x = b; x = x.x;` with `x` read
// afterwards. Only the overwrite's value may receive `b`, never its target.
var o = { a: { x: 7 } };
class D {
  constructor(p) { var b = p.a; var x = b; x = x.x; this.c = b; this.d = x; }
  m() { return [this.c, this.d]; }
}
print(JSON.stringify(new D(o).m()));
