// fix1090-1214: an arrow the source leaves anonymous (`.name === ""`) must stay
// anonymous after decompilation: assigned to a member after creation, read
// out of an array, passed as an argument, returned. Control: an arrow bound
// by `var` takes the binding's name.
function show(f) { return f.name || 'anon'; }
function viaMember() {
  var o = {};
  o.k = () => 1;
  return o.k() + ':' + show(o.k);
}
print(viaMember());
print([() => 1][0]() + ':' + show([() => 1][0]));
print(show(() => 2));
function make() { return (x) => x + 1; }
print(make()(1) + ':' + show(make()));
var named = () => 3;
print(named() + ':' + show(named));
