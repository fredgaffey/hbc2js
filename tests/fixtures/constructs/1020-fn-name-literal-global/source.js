// hunt3-1214: a function whose bytecode name is `undefined`, `NaN` or
// `Infinity` -- names the emitter prints as bare identifiers for literal
// values -- and whose body reads that value. Binding the function under that
// name would make the body's `undefined` / `NaN` / `Infinity` resolve to the
// function itself.
var o = {
  undefined: function () { return undefined; },
  NaN: function () { return NaN; },
  Infinity: function () { return -Infinity; },
};
print(o.undefined(), o.NaN(), o.Infinity());
print(o.undefined.name, o.NaN.name, o.Infinity.name);
function pick(k) {
  var fns = { undefined: function (x) { return x === undefined ? 'u' : typeof x; } };
  return fns[k];
}
print(pick('undefined')(), pick('undefined')(1), pick('undefined').name);
