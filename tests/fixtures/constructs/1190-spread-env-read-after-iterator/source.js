// huntf-1214: `f(...it, ...x)` / `[...it, ...x]` with `x` a captured variable
// the iterator reassigns. hermesc reads `x` AFTER the first spread runs the
// iterator, then passes the first spread's returned index as the LAST operand
// of the second spread: `r5 = arraySpread(T, it, 0); r6 = x; arraySpread(T,
// r6, r5)`. expr-rebuild folded `r6 = x` into the call and then the impure
// `r5 = arraySpread(...)` into its last operand, so the decompiled code read
// `x` before the iterator reassigned it.
(function () {
  "use strict";
  var log = [];
  var x = ["x0"];
  var mut = {
    [Symbol.iterator]() {
      var i = 0;
      return {
        next() {
          if (i === 0) { x = ["x1"]; log.push("next"); }
          return { done: i >= 1, value: i++ };
        }
      };
    }
  };
  function f() { return Array.prototype.join.call(arguments, "|"); }
  function C() { this.v = Array.prototype.join.call(arguments, "|"); }
  var y = ["y0"];
  var mutY = { [Symbol.iterator]() { var done = false; return { next() { var d = done; done = true; y = ["y1"]; return { done: d, value: "m" }; } }; } };
  print("call", f(...mut, ...x));
  x = ["x0"];
  print("array", [...mut, ...x].join("|"));
  x = ["x0"];
  print("new", new C(...mut, ...x).v);
  print("local", f(...mutY, ...y), [...mutY, ...y].join("|"));
  print("log", log.join(","));
})();
