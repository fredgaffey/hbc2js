// gen3-1214 (exception-heavy random programs, seed 67): a do-while whose body
// is three nested try/finally statements, the innermost finally holding its
// own try/catch. hermesc hoists the loop bound `3` into a register at entry;
// at HBC 84/94 try-tail moves the bound's read out of the guarded `try`, after
// a `try` whose exception copy of the finally escapes. expr-rebuild's dead-store
// scan stopped at that escape, never saw the read, credited a later store of
// the register, and deleted the entry constant: the loop ran once.
"use strict";
var L = [];
function t(i, v) { L.push(i); return v; }
function S(v) { return String(v); }
function g(a, b, c, d, o) {
  var r = [];
  try {
    var m59 = 0;
    do {
      try {
        var m60 = 0;
        try {
          try {
            r.push(a, a);
          } finally {
            try {
              r.push(t(275, 0));
            } catch (e221) {}
          }
        } finally {
          r.push("df", m60);
        }
      } finally {
        r.push("df", m59);
      }
    } while (++m59 < 3);
  } catch (e218y) {
    r.push("y", e218y);
  }
  return r.map(S).join() + ";" + [a, b, c, d].map(S).join();
}
console.log(g(0, 1, 2, 3), g(1, 2, 0, 1), L.join());
