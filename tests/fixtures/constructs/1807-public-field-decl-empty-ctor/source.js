// public-fields: an emptied zero-parameter constructor is dropped, one with
// a parameter is kept (C.length).
class A { a = 1; }
class B { a = 1; constructor(x) {} }
print(new A().a, A.length, new B(0).a, B.length);
