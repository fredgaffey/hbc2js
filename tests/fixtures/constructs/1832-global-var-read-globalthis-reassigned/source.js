// global-var-read: an explicit `globalThis.note` is a read of the global
// property `globalThis`, which user code may reassign; only the
// GetGlobalObject register licenses the fold. Must print fake/fake/real.
var note = function (x) { return "real:" + x; };
function viaExplicit() { return globalThis.note("e"); }
function viaExplicit2() { var f = globalThis.note; return f("f"); }
function viaBare() { return note("b"); }
globalThis.globalThis = { note: function (x) { return "fake:" + x; } };
print(viaExplicit(), viaExplicit2(), viaBare());
