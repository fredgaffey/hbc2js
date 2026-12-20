// fix1090-1214: a function expression created on every loop iteration (the
// emitter prints such a closure as a named expression at its creation site)
// and an immediately-invoked one must keep `.name === ""`. Control: a named
// function expression keeps its own name.
function show(f) { return f.name || 'anon'; }
function collect() {
  var out = [];
  for (var i = 0; i < 2; i++) {
    out.push(function () { return i; });
  }
  var hold = {};
  for (var j = 0; j < 2; j++) {
    hold['h' + j] = function () { return j; };
  }
  return out.map(show).join(',') + '|' + show(hold.h0) + ',' + show(hold.h1);
}
print(collect());
print((function () { return show(arguments.callee); })());
var keep = function inner() { return 1; };
print(show(keep));
