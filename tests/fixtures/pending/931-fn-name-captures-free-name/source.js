// docs/BUGS.md row "A function whose recovered name fn-naming refuses keeps
// .name _fnN", residual class `captures-free-name`. docs/BUGS-TRIAGE-1213.md
// item 2. The function's source name is the property key it is defined under
// (SetFunctionName), and its body reads ANOTHER binding of that same name (a
// global here, an outer local below). Naming the expression `probe` would make
// the body read itself, so fn-naming refuses and `.name` prints `_fnN`.
var probe = "global-probe";
var o = { probe: function () { return probe; } };
print(o.probe.name + " " + o.probe());
function outer() {
  var step = 2;
  var t = { step: function (n) { return n + step; } };
  return t.step.name + " " + t.step(40);
}
print(outer());
var r = { probe: () => probe + "!" };
print(r.probe.name + " " + r.probe());
