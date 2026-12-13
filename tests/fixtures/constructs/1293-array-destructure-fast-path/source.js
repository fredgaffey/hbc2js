// IteratorBegin on a real array whose Symbol.iterator is the original
// Array.prototype.values takes the VM's index fast path: the array iterator's
// next method is never called, so replacing %ArrayIteratorPrototype%.next is
// invisible to array destructuring and for-of over arrays.
var AIP = Object.getPrototypeOf([][Symbol.iterator]());
var on = AIP.next;
AIP.next = function () { print('aip.next'); return on.call(this); };
var [a, b] = [7, 8];
print(a, b);
for (var x of [1, 2]) print(x);
var arr = [1, 2, 3];
for (var y of arr) { print(y); if (y === 1) arr.push(4); }
var [, , ...rest] = [1, 2, 3, 4];
print(rest.join());
var sub = Object.setPrototypeOf([5], Object.create(Array.prototype));
var [c] = sub; print(c);
var own = [1, 2]; own[Symbol.iterator] = function* () { yield 'own'; };
var [d] = own; print(d);
AIP.next = on;
