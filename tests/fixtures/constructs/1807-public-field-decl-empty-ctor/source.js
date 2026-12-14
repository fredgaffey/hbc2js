// public-fields: an emptied zero-parameter constructor is dropped, one with
// a parameter is kept (C.length). The loop and template literal keep the v99
// opcode-table probe unambiguous.
class A { a = 1; }
class B { a = 1; constructor(x) {} }
var parts = [];
for (var i = 0; i < 2; i++) parts.push(`${i}:${typeof parts}`);
print(new A().a, A.length, new B(0).a, B.length, parts.join());
