// 860: closure-naming (ladder section 5.4, spec 36). An environment slot that
// holds exactly one named closure, stored once before anything can read it,
// takes that closure's name in every function touching the slot; every other
// slot keeps its `_eD_S` name.

// Positive: `helper` and `runner` are each stored once, at the top of `outer`,
// and read from nested closures.
function outer(seed) {
  function helper(x) { return x + seed; }
  var total = 0;
  const run = function runner(k) { total += helper(k); return "t" + total; };
  return function tick(k) { return run(k) + helper(1); };
}
print("outer:", outer(3)(4), outer(1)(2));

// Shadow: the slot's closure is named `fmt`, and a closure nested under the
// owner declares its own `fmt`, so renaming the slot to `fmt` there would be
// captured by the inner binding. The slot keeps its `_eD_S` name.
function shadowed() {
  const outerFmt = function fmt(v) { return "<" + v + ">"; };
  return function use(x) {
    function fmt(y) { return "[" + y + "]"; }
    return [outerFmt(x), fmt, outerFmt];
  };
}
const pair = shadowed()(5);
print("shadowed:", pair[0], pair[1](6));

// Two stores: the slot is not one closure's binding.
function twice(flag) {
  function pickA() { return "a"; }
  function pickB() { return "b"; }
  var pick = pickA;
  if (flag) pick = pickB;
  return function () { return pick(); };
}
print("twice:", twice(true)(), twice(false)());

// Read before the store: a call runs before `later` is assigned, and it
// observes the slot as undefined. Hoisting the name onto the declaration
// would make it a function.
function early() {
  var log = [];
  function note(s) { log.push(s); return log.length; }
  function peek() { return typeof later; }
  var first = peek();
  var later = function laterFn() { return note("x"); };
  return function () { return first + later() + note("y") + peek(); };
}
print("early:", early()());

// Global clash: a nested closure reads a global with the closure's name.
globalThis.tag = function () { return "G"; };
function clash() {
  const pick = function tag() { return "L"; };
  return function () { return pick() + tag(); };
}
print("clash:", clash()());
