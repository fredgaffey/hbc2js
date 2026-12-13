// docs/BUGS.md 2026-11-10 (adversarial 79 residual): a computed object-literal
// key that is not a static string defines an own property even when it
// evaluates to "__proto__" at runtime, and a literal with a `__proto__:` parent
// defines its computed keys rather than running the parent's setters. Lowering
// PutOwnByVal to `o[k] = v` ([[Set]]) got both wrong.
function k() { return "__proto__"; }
var o = { [k()]: { fake: 1 }, z: 2 };
print(Object.getPrototypeOf(o) === Object.prototype, o.fake, Object.keys(o).join(","), JSON.stringify(Object.getOwnPropertyDescriptor(o, "__proto__")));
var log = [];
var parent = { set a(v) { log.push("a=" + v); }, set b(v) { log.push("b=" + v); } };
function kb() { return "b"; }
var q = { __proto__: parent, [kb()]: 2 };
print(log.join(";"), Object.keys(q).join(","), q.b, Object.getPrototypeOf(q) === parent);
function make(key, v) { return { __proto__: parent, [key]: v, [k()]: 3 }; }
var r = make("a", 7);
print(log.join(";"), Object.keys(r).join(","), r.a, Object.getPrototypeOf(r) === parent);
