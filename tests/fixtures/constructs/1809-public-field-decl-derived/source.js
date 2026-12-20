// public-fields: a derived class is refused (PF-D); its base still lifts.
function note(t, v) { print(t); return v; }
class B { a = 1; }
class D extends B { c = note("c", 3); constructor() { super(); print("ctor", this.a); } }
var d = new D();
print(Object.keys(d).join());
