// A class nested in an object literal whose constructor is not raised by
// class-recover (findings row 14, from 1813): the output must still behave as
// a class -- a call without `new` throws, `prototype` is non-writable, and
// the value is not a plain function.
var ns = { X: class X { constructor() { this.size = 3; } } };
function callPlain(F) { try { F(); return "called"; } catch (e) { return e instanceof TypeError ? "TypeError" : "other"; } }
var d = Object.getOwnPropertyDescriptor(ns.X, "prototype");
print(typeof ns.X, callPlain(ns.X), d.writable, new ns.X().size);
// Same shape one function deep: the class is created inside a function body.
function make() { var o = { Y: class Y { constructor(v) { this.v = v; } } }; return o.Y; }
var Y = make();
print(typeof Y, callPlain(Y), Object.getOwnPropertyDescriptor(Y, "prototype").writable, new Y(7).v);
