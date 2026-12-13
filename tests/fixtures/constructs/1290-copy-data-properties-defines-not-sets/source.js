// HermesBuiltin.copyDataProperties (object rest / object spread) creates data
// properties on the target with DefineOwnProperty, never [[Set]]: an inherited
// setter on Object.prototype must not run, and an own "__proto__" key on the
// source must become an own "__proto__" property, not a prototype change.
var src = JSON.parse('{"__proto__":{"x":1},"y":2}');
var {y, ...r} = src;
print(Object.keys(r).join(), Object.getPrototypeOf(r) === Object.prototype, r.x);
var o = {...src};
print(Object.keys(o).join(), Object.getPrototypeOf(o) === Object.prototype, o.x);
Object.defineProperty(Object.prototype, 'q', {set: function (v) { print('setter', v); }, configurable: true});
var {a, ...r2} = {a: 1, q: 2};
print(Object.keys(r2).join(), r2.q);
var o2 = {...JSON.parse('{"q":3}')};
print(Object.keys(o2).join(), o2.q);
