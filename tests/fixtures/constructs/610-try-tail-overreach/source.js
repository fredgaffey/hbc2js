// A try/catch/finally whose try block runs code after the protected call
// (the inlined normal-path copy of the finally). The lexical try reaches past
// the bytecode region, so the emitter guards the handler on `__pc`; hoisting
// the over-reaching tail out of the try makes the guard and every `__pc`
// store unnecessary. Throws from the tail must still escape the catch.
var depth = 0;
var reports = [];
function guarded(fn, arg) {
  try {
    depth++;
    return fn(arg);
  } catch (e) {
    reports.push("caught " + e);
    return null;
  } finally {
    depth--;
  }
}
var bad = { valueOf: function () { throw "from-valueOf"; } };
print(guarded(function (x) { return x * 2; }, 21), depth);
print(guarded(function (x) { throw "boom" + x; }, 1), depth, reports.join());
depth = bad;
try { guarded(function (x) { return x; }, 5); } catch (e) { print("escaped " + e, reports.length); }
depth = 0;
function plain(fn) {
  var log = "";
  try {
    log += "a";
    fn();
    log += "b";
  } catch (e) {
    return log + "!" + e;
  }
  log += "c";
  return log;
}
print(plain(function () {}), plain(function () { throw 7; }));
