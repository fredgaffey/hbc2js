// Note: the R4b (member-key name) half is pinned by pending/1154-r4b-member-key-name.
// hunt10-1214: a function the source leaves anonymous (`.name === ""`: an
// assignment to a member, a call argument, an array element, a comma operand)
// must stay anonymous. The emitter prints it as `function _fnN` (`.name`
// "_fnN") and fn-naming's R4b names it from the member key (`.name` "v"),
// so a `fn.name || fallback` display-name idiom reads the wrong string.
function viaMember() {
  var o = {};
  o.v = function () { return 1; };
  return o.v() + ':' + (o.v.name || 'anon');
}
print(viaMember());
function viaArgument(f) { return f.name || 'anon'; }
print(viaArgument(function () {}));
function viaArray() {
  var a = [function () { return 2; }];
  return a[0]() + ':' + (a[0].name || 'anon');
}
print(viaArray());
function viaComma() {
  var g = (0, function () { return 3; });
  return g() + ':' + (g.name || 'anon');
}
print(viaComma());
