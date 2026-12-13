// hunt3-1214: an env slot holding a closure whose bytecode name is one the
// language binds implicitly in every function (`arguments`) or the emitter
// prints as a literal (`undefined`, `NaN`, `Infinity`). Renaming the slot to
// that name makes an inner closure's call of it read its own `arguments`
// object (or the literal value) instead of the slot.
function viaArguments() {
  var a = function arguments() { return 'A'; };
  return (function () { return a() + arguments.length; })(1, 2);
}
print(viaArguments());
function viaUndefined() {
  var u = function undefined() { return 'U'; };
  return (function () { return u() + (typeof undefined); })();
}
print(viaUndefined());
function viaNaN() {
  var n = function NaN() { return 'N'; };
  return (function (x) { return n() + (x !== x); })(NaN);
}
print(viaNaN());
function viaInfinity() {
  var i = function Infinity() { return 'I'; };
  return (function (d) { return i() + (1 / d === Infinity); })(0);
}
print(viaInfinity());
