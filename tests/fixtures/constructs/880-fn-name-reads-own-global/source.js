// fix-closure-identity-2 (captures-free-name residual): a function whose
// bytecode name is a global its own body reads (`JSON`, `Math`, a global
// `probe`) kept `.name` `_fnN` under `--passes on`: binding the name would
// make the body read the function instead of the global. Covers a root
// declaration (created once) and a section-12 function expression (created
// in a loop), both reading the global they are named after.
var probe = 'global-probe';
var codec = {
  JSON: function (v) {
    return JSON.stringify(v);
  },
};
var reader = {
  probe: function () {
    return probe;
  },
};
function makeAll() {
  var out = [];
  for (var i = 0; i < 2; i++) {
    out.push({
      Math: function (a, b) {
        return Math.max(a, b);
      },
    }.Math);
  }
  return out;
}
var all = makeAll();
print('decl:', codec.JSON.name, codec.JSON([1, 'a']));
print('probe:', reader.probe.name, reader.probe());
print('expr:', all[0].name, all[1](2, 5), all[0] !== all[1]);
var d = Object.getOwnPropertyDescriptor(codec.JSON, 'name');
print('attrs:', d.writable, d.enumerable, d.configurable);
