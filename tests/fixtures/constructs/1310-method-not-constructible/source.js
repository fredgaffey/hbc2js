// A shorthand method is not a constructor; a plain function expression is.
// hermesc v98+ marks methods non-constructible; the decompile prints them as
// ordinary functions (docs/BUGS.md, wontfix by decision Q4 2026-12-14).
var o = {
  m() { return 1; },
  f: function () { return 2; },
};
function probe(label, fn) {
  var out;
  try { out = fn(); } catch (e) { out = "throws " + e.constructor.name; }
  print(label + ": " + out);
}
probe("typeof m.prototype", function () { return typeof o.m.prototype; });
probe("prototype in m", function () { return "prototype" in o.m; });
probe("new o.m()", function () { new o.m(); return "ok"; });
probe("typeof f.prototype", function () { return typeof o.f.prototype; });
probe("new o.f()", function () { new o.f(); return "ok"; });
