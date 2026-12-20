// A class constructor the class-recover rung does not raise (a class
// returned straight from a function, an anonymous class expression stored
// straight to a global, a class called without `new` inside a closure) must
// still be a class: its `prototype` is non-writable, and calling it without
// `new` throws the VM's class-constructor TypeError, not whatever the
// constructor body happens to do with an undefined `new.target`.
function desc(C) {
  var d = Object.getOwnPropertyDescriptor(C, "prototype");
  return [d.writable, d.enumerable, d.configurable].join();
}
function make() { class Made { constructor(a, b) { this.a = a; } } return Made; }
var Anon = class {};
var Made = make();
print(desc(Made), desc(Anon), Made.length, Made.name, Anon.name);
Made.prototype = { z: 1 };
print(new Made(5).z, new Made(5).a);
function probe(label, f) {
  try { f(); print(label, "no throw"); } catch (e) { print(label, e.constructor.name, e.message); }
}
probe("Made()", function () { Made(1); });
probe("Anon()", function () { Anon(); });
probe("inner()", function () { class Inner { constructor() { this.q = 1; } } Inner(); });
print(new Anon() instanceof Anon, typeof Anon.prototype.constructor);
