// A class named by its property key (NamedEvaluation) whose body reads the
// host global of the same name: class-recover refuses the name (R-C13), and
// the fallback must still give the class `.name === "print"`.
var o = { print: class { m() { return typeof print; } } };
print(new o.print().constructor.name);
print(o.print.name);
print(new o.print().m());
// Same for a var-bound class reading its own global binding.
var Foo = class { who() { return Foo === K ? "self" : "other"; } };
var K = Foo;
print(K.name, new K().who());
new o.print();
