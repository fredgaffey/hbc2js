// docs/BUGS.md row "spec 27 section 9.5, premise A-PROTO" (src/emit/iife-escape.ts).
// docs/BUGS-TRIAGE-1213.md item 3. Fixture 79's interleaved inlined IIFEs
// (hermesc v98+ schedules `_e0_0 = a1; _e1_0 = a2; arr = new Array(2);
// arr[0] = x; arr[1] = y`), run after the program has installed accessors
// for "0" and "1" on Array.prototype. The array literal's elements are DEFINED
// (PutOwnByIndex), so no accessor may run; and if a decompiled `arr[0] = x`
// did run one, the accessor reads every closure it can reach and so would
// observe an environment store moved past it by the IIFE regrouping.
var seen = [];
var lastY = null;
Object.defineProperty(Array.prototype, "0", {
  configurable: true,
  get: function () { return "proto0"; },
  set: function (v) { seen.push("set0:" + (typeof v === "function" ? v() : v) + ":" + (lastY ? lastY() : "-")); },
});
Object.defineProperty(Array.prototype, "1", {
  configurable: true,
  get: function () { return "proto1"; },
  set: function (v) { seen.push("set1:" + (typeof v === "function" ? v() : v)); },
});
function pair(p, q) {
  var x, y;
  (function () {
    var a = p;
    x = function () { return a; };
  })();
  (function () {
    var b = q;
    y = function () { return b; };
    lastY = y;
  })();
  return [x, y];
}
var two = pair(3, 4);
print(two[0]() + two[1]());
var again = pair(5, 6);
print(again[0]() + again[1]());
print("seen=" + seen.join(","));
delete Array.prototype[0];
delete Array.prototype[1];
