// Arrows see the enclosing function's `arguments` and `new.target`.
function g() {
  return (() => arguments[0])();
}
print("g", g(7, 8), g());

function count() {
  var f = () => arguments.length;
  return f(1, 2, 3, 4);
}
print("count", count("a", "b"));

function C() {
  this.t = (() => new.target)() === C;
}
print("C new", new C().t);

function D() {
  var nt = () => new.target;
  return nt() === undefined ? "call" : "new";
}
print("D", D(), typeof new D());

function E() {
  var nested = () => () => arguments[1];
  return nested()();
}
print("E", E("x", "y"));
