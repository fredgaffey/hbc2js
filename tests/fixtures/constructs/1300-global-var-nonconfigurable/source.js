// q5-declglobal-1214 (F5a): a top-level `var` and a top-level function are
// non-configurable, enumerable, writable properties of the global object
// (CreateGlobalVarBinding / CreateGlobalFunctionBinding with D = false):
// `delete` returns false (TypeError in strict mode) and the binding survives.
var x = 1;
function g() {}
var d = Object.getOwnPropertyDescriptor(globalThis, "x");
print(d.configurable, d.enumerable, d.writable);
print(delete globalThis.x, typeof x, x);
print(delete globalThis.g, typeof g);
(function () { "use strict"; try { delete globalThis.x; print("no throw"); } catch (e) { print(e.constructor.name); } })();
