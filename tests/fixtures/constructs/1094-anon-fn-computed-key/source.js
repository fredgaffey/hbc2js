// fix1090-1214: functions under computed keys. The `.name` printed here is
// whatever the bytecode records; a literal-keyed member keeps its key name,
// a function assigned after creation through a computed key or an index
// stays anonymous. (A computed key INSIDE a literal, `{ [k]: function () {} }`,
// is left out: Hermes v84-v96 record "" there while Node and v99 name it.)
function show(f) { return f.name || 'anon'; }
var k = 'm';
var o = { lit: function () { return 1; } };
o[k] = function () { return 2; };
print(show(o.lit) + ',' + show(o.m));
var arr = [];
arr[0] = function () { return 3; };
print(show(arr[0]));
