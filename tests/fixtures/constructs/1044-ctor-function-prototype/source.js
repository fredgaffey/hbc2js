// fnparent-1214: a base-class constructor allocates its receiver with
// NewObjectWithParent(new.target.prototype). When that prototype is a
// FUNCTION (here via Reflect.construct with a new.target whose `prototype`
// is a function) the function is the receiver's prototype, as in
// OrdinaryCreateFromConstructor.
class C {
  constructor(x) { this.x = x; }
  get twice() { return this.x * 2; }
}
function H() { return 0; }
H.htag = 'htag';
function G() {}
G.prototype = H;
var r = Reflect.construct(C, [4], G);
print(Object.getPrototypeOf(r) === H, r.htag, r.x, r.twice);
var c = new C(5);
print(Object.getPrototypeOf(c) === C.prototype, c.twice);
function K() {}
K.prototype = 7;
var r2 = Reflect.construct(C, [6], K);
print(Object.getPrototypeOf(r2) === Object.prototype, r2.x);
