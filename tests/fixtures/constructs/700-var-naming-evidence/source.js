// var-naming evidence widening (varname-1130, spec 07 section 4.2 rules
// 16-23): registers holding `this`, a `typeof` result, a string
// concatenation, a global alias, a reserved-word property, a verb-prefixed
// call result, and a counter-indexed element each earn a readable name.
function Box(v) { this.v = v; }
Box.prototype.describe = function (tag) {
  var me = this;
  var kind = typeof me.v;
  var label = "box:" + tag;
  var parts = [];
  for (var i = 0; i < 2; i++) parts.push(label + kind);
  return function () { return me.v + parts.join(","); };
};
function getValue(o) { return o.v * 2; }
function run(mod, list) {
  var dflt = mod["default"];
  var v = getValue(dflt);
  var out = 0;
  for (var i = 0; i < list.length; i++) out += list[i] * v;
  return out > 100 ? fail(out) : out;
}
function fail(n) {
  var err = new Error("big " + n);
  err.code = n;
  return err.message + ":" + err.code;
}
var b = new Box(3);
print(b.describe("t")(), run({ default: b }, [1, 2, 3]), run({ default: b }, [100]));
