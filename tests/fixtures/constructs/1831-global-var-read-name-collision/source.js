// global-var-read: a declared global read inside a function whose own
// bytecode name is that global's name (an object method `note` calling the
// global `note`) is NOT folded: the emitter may print that name as a binding
// function name, which would capture the bare read -- also from a function
// nested inside it (obj3).
var note = function (x) { return "global:" + x; };
var obj = { note: function () { return note("o"); } };
var obj2 = { note() { return note("m"); } };
var obj3 = { note() { return [1].map(function () { return note("i"); }).join(); } };
function outer() { return function note3() { return note("n"); }; }
print(obj.note(), obj2.note(), obj3.note(), outer()());
