// A global read inside a class member must not fold to a bare name that the
// recovered class name would capture.
var Foo = class { who() { return Foo; } };
var K = Foo;
Foo = "rebound";
print(new K().who());

// Class expression bound to a different variable: the class's own name is
// the inner binding name, but the global read is of a different name.
var Bar = class Baz { who() { return typeof Baz === "function" ? "inner" : "?"; } peer() { return Bar; } };
var KB = Bar;
Bar = "bar-rebound";
print(new KB().who(), new KB().peer());

// Nested class: inner member reads the outer class's global binding.
var Outer = class {
  make() {
    var Inner = class { get() { return Outer; } };
    return new Inner().get();
  }
};
var KO = Outer;
Outer = "outer-rebound";
print(new KO().make());

// Static method reading the global.
var Stat = class { static s() { return Stat; } };
var KS = Stat;
Stat = "stat-rebound";
print(KS.s());

// Host globals: a class takes its name from a property key (NamedEvaluation),
// so the recovered `class print {}` would capture a bare `print` read.
var o1 = { print: class { who() { print("host print reached"); return 1; } } };
print(new o1.print().who());

// Class bound to a different variable, named after a host global.
var Q = { Math: class { m() { return Math.max(1, 2); } } }.Math;
print(new Q().m());

// Nested class: the inner member reads the host global the OUTER class is named after.
var o2 = { JSON: class { make() { var I = class { g() { return JSON.stringify([1]); } }; return new I().g(); } } };
print(new o2.JSON().make());

// Static method reading the host global its class is named after.
var o3 = { Reflect: class { static s() { return Reflect.ownKeys({ a: 1 }).length; } } };
print(o3.Reflect.s());

// The constructor body is in the class scope too.
var o4 = { print: class { constructor() { print("ctor reached host print"); } } };
new o4.print();
