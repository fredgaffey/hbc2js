// emit-hunt-1214 (E2): a shorthand or method `__proto__` in an object
// literal is an OWN property named "__proto__", not a prototype set. hermesc
// v94/v96 build it with PutNewOwnById "__proto__", which the emitter printed
// as `o.__proto__ = v` -- a [[Set]] that runs Object.prototype's __proto__
// setter instead. (hermesc v84 compiles the shorthand as a prototype set
// itself, so this fixture is v94+ like the rest of the tier.)
var __proto__ = [1];
var sh = { __proto__, q: 1 };
print("sh", Array.isArray(sh.__proto__), Object.getPrototypeOf(sh) === Object.prototype, Object.keys(sh).join());
var sh2 = { __proto__() { return 9; } };
print("sh2", typeof sh2.__proto__, sh2.__proto__(), Object.getPrototypeOf(sh2) === Object.prototype);
function mk(v) { var __proto__ = v; return { __proto__ }; }
var m = mk(null);
print("mk", Object.getPrototypeOf(m) === Object.prototype, m.__proto__, Object.prototype.hasOwnProperty.call(m, "__proto__"));
