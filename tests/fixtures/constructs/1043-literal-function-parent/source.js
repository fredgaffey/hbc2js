// fnparent-1214: `{__proto__: F}` with a FUNCTION F makes F the prototype
// (the VM's NewObjectWithParent rule is "is an object", and functions are
// objects); null gives a null prototype, any other primitive gives
// Object.prototype. The lowering's guard once tested `typeof p === "object"`
// only, so a function parent was dropped for Object.prototype.
function F() { return 1; }
F.tag = 'ftag';
function mk(p, x) { return { __proto__: p, x: x }; }
var o = mk(F, 1);
print(Object.getPrototypeOf(o) === F, o.tag, o.x, typeof o.call);
var a = (x) => x;
var o2 = mk(a, 2);
print(Object.getPrototypeOf(o2) === a, o2.x);
var o3 = mk(null, 3);
print(Object.getPrototypeOf(o3), o3.x);
var o4 = mk('s', 4);
print(Object.getPrototypeOf(o4) === Object.prototype, o4.x);
var o5 = mk({ q: 9 }, 5);
print(o5.q, o5.x);
var lit = { __proto__: F, y: 6 };
print(Object.getPrototypeOf(lit) === F, lit.y);
