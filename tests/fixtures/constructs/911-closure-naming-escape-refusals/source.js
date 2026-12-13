// 911: closure-naming v2 refusals (spec 38 section 5). A closure that reads
// the slot escapes before the store, so it can observe the slot as
// undefined: the slot keeps its `_eD_S` name.

// Passed: a closure reading `fmt` is handed to a call before the store.
function passed(register) {
  register(function early() { return typeof fmt; });
  var fmt = function fmtName(v) { return "<" + v + ">"; };
  return function () { return fmt(1); };
}
var hooks = [];
print("passed:", passed(function (f) { hooks.push(f); print("at register:", f()); })(), hooks[0]());

// Called through a hoisted declaration that reads the slot.
function called(load) {
  function probe() { return typeof show; }
  var seen = load(probe);
  var show = function shower(v) { return "[" + v + "]"; };
  return function () { return seen + show(2) + probe(); };
}
print("called:", called(function (f) { return f(); })());

// Stored: a slot-reading closure is stored on an object before the store.
function stored(box, load) {
  box.peek = function () { return typeof val; };
  load(box);
  var val = function valued() { return 7; };
  return function () { return val() + box.peek(); };
}
print("stored:", stored({}, function (b) { print("during load:", b.peek()); })());
