// spec 33 / clospos regression. A generator (or async function) created inside
// a try block or an if branch has its only CreateClosure site off the entry
// block. Moving that closure to its use site as a function expression hid the
// generator stub from generator recovery, so the probe saw a plain Function
// instead of a GeneratorFunction (RN's regenerator-runtime guard then
// polyfilled when the original did not). Variants: async probe in an if
// branch, and the Babel shape `return (f = function* () {})()`.
"use strict";
function hasNativeConstructor(f, name) {
  var p = Object.getPrototypeOf(f);
  return !!p && p.constructor.name === name;
}
function factory(probe, polyfill) {
  var t;
  try {
    t = probe(function* () {}, "GeneratorFunction");
  } catch (n) {
    t = false;
  }
  t || polyfill("regeneratorRuntime");
  return t;
}
function asyncProbe(probe, flag) {
  var r = "none";
  if (flag) {
    r = probe(async function () {}, "AsyncFunction");
  }
  return r;
}
function babel(x) {
  var f;
  return (f = function* () { yield x; yield x + 1; })();
}
print(factory(hasNativeConstructor, function (n) { print("polyfill " + n); }));
print(asyncProbe(hasNativeConstructor, true), asyncProbe(hasNativeConstructor, false));
var g = babel(4);
print(g.next().value, g.next().value, g.next().done);
