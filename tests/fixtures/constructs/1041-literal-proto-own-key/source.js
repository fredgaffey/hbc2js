// hunt5-1214: a literal property *named* "__proto__" that is not the
// `__proto__: v` prototype form -- a method `__proto__() {}` or a computed
// `["__proto__"]: v` -- is an own data property. Hermes stores it with
// PutNewOwnById "__proto__", which as `o.__proto__ = v` would instead run
// the Object.prototype setter and change the prototype.
function mkMethod(v) { return { __proto__() { return v; } }; }
var m = mkMethod(3);
print(Object.getPrototypeOf(m) === Object.prototype, typeof Object.getOwnPropertyDescriptor(m, '__proto__'), Object.keys(m).join());
function mkComputed(v) { return { ['__proto__']: v, z: 1 }; }
var c = mkComputed({ q: 1 });
print(c.q, Object.keys(c).join(), Object.getPrototypeOf(c) === Object.prototype);
function mkShorthand(v) { var __proto__ = v; return { __proto__, w: 2 }; }
var s = mkShorthand({ q: 2 });
print(s.q, Object.keys(s).join(), typeof s.__proto__);
