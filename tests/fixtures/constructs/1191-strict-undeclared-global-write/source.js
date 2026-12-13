// huntf-1214: in strict code, assigning an undeclared global (`x = v` with no
// `x` anywhere) throws a ReferenceError. hermesc emits `TryPutById` (store, or
// throw if the property does not exist); the emitter lowered it to a plain
// `G.x = v`, so the decompiled code silently created the global instead.
// Declared globals, a global created at run time, and the sloppy write stay
// plain stores.
var declared = 1;
// Only the error kind is printed: the message text differs between engines.
function show(e) { return e instanceof ReferenceError ? e.name : "other " + e.name; }
(function () {
  "use strict";
  var log = [];
  try { undeclaredA = (log.push("rhs"), 5); print("A", "no error"); } catch (e) { print("A", show(e), log.join(), typeof undeclaredA); }
  declared = 2;
  print("declared", declared);
  globalThis.later = 0;
  later = 3;
  print("later", later);
  for (var i = 0; i < 2; i++) {
    try { inLoop = i; print("loop", i, inLoop); } catch (e) { print("loop", i, show(e)); globalThis.inLoop = -1; }
  }
})();
(function () {
  sloppyB = 4;
  print("sloppy", sloppyB, delete globalThis.sloppyB);
})();
