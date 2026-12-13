// IteratorBegin / IteratorNext / IteratorClose call the iterator methods
// directly; a program that replaces Function.prototype.call must not see
// those calls.
var calls = 0;
var orig = Function.prototype.call;
var it = { i: 0, [Symbol.iterator]() { return this; }, next() { return { value: this.i++, done: this.i > 3 }; }, return() { print('return'); return {}; } };
Function.prototype.call = function () { calls++; return orig.apply(this, arguments); };
for (var x of it) print(x);
it.i = 0;
var [p, q] = it;
print(p, q);
var s = new Set([5, 6]);
var [m, n] = s;
print(m, n, 'calls', calls);
