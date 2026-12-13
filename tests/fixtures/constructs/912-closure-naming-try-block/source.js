// 912: closure-naming v2 (spec 38 section 5). The store sits inside a
// top-level try block. Renaming is sound when nothing a throw before the
// store can reach (the handler, code after the try) reads the slot.
function guarded(load) {
  function both() { return fmt(1) + "," + fmt(2); }
  try {
    var base = load("b");
    var fmt = function shown(v) { return base + v; };
    print("guarded:", both());
  } catch (e) {
    print("caught:", e.message);
  }
}
guarded(function (n) { return n; });
guarded(function (n) { throw new Error("no " + n); });

// Refusal: a closure created after the try reads the slot, and a caught throw
// before the store leaves it undefined there.
function leaky(load) {
  function kind() { return typeof g; }
  try {
    load("x");
    var g = function gee() { return 1; };
  } catch (e) {}
  return kind;
}
print("leaky:", leaky(function () {})(), leaky(function () { throw 0; })());
