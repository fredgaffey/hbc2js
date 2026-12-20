// fix1090-1214: callbacks handed straight to a call, stored through a
// computed member, or kept in a conditional must keep `.name === ""`.
// Control: a callback that is a declared function keeps its name.
function show(f) { return f.name || 'anon'; }
function apply(f, v) { return show(f) + '=' + f(v); }
print(apply(function (v) { return v * 2; }, 2));
print(apply((v) => v + 1, 2));
var table = {};
var key = 'slot';
table[key] = function () { return 0; };
print(show(table.slot));
var pick = Math.random() < 2 ? function () { return 1; } : null;
print(show(pick));
function declared(v) { return v; }
print(apply(declared, 5));
print([1, 2].map(function (v) { return v * 3; }).join(','));
