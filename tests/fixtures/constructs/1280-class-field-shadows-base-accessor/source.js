// huntq-1214: a class field is a [[DefineOwnProperty]] on the instance
// (hermesc v98/v99 emit DefineOwnById / PutOwnByVal on `this`), so a base
// class accessor of the same name must neither run its setter nor make a
// getter-only field throw. Printing the field as `this.x = v` ([[Set]]) ran
// Base's setter and threw "Cannot assign to property 'y' which has only a
// getter".
var log = "";
function show(tag, o) {
  var ks = Object.getOwnPropertyNames(o), s = "";
  for (var j = 0; j < ks.length; j++) {
    var d = Object.getOwnPropertyDescriptor(o, ks[j]);
    s += ks[j] + ":" + d.value + (d.writable ? "W" : "") + (d.enumerable ? "E" : "") + (d.configurable ? "C" : "") + " ";
  }
  print(tag, s, "log=" + log);
  log = "";
}
class Base {
  set x(v) { log += "Base.x=" + v + ";"; }
  get y() { return "baseY"; }
  set z1(v) { log += "Base.z1=" + v + ";"; }
}
class Derived extends Base {
  x = 5;
  y = 6;
  ["z" + 1] = 7;
  w = this.x;
}
show("derived", new Derived());
class Plain {
  a = 1;
  b = this.a + 1;
}
Object.defineProperty(Object.prototype, "b", { set: function (v) { log += "OP.b=" + v + ";"; }, configurable: true });
show("plain", new Plain());
delete Object.prototype.b;
