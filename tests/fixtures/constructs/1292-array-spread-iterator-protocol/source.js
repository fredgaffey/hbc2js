// HermesBuiltin.arraySpread follows IteratorStep: the next method is read once
// (GetIterator), every result must be an object (TypeError otherwise), and the
// copy into the fresh array defines elements rather than assigning them.
function f(a) { return [0, ...a]; }
var it = { i: 0, [Symbol.iterator]() { return this; }, next() { if (this.i === 0) this.next = function () { return { done: true }; }; this.i++; return { value: this.i, done: this.i > 3 }; } };
print(f(it).join());
var bad = { [Symbol.iterator]() { return { n: 0, next() { return this.n++ < 2 ? 1 : { done: true }; } }; } };
try { print(f(bad).length); } catch (e) { print('E', e instanceof TypeError); }
var prim = { [Symbol.iterator]() { return 5; } };
try { print(f(prim).length); } catch (e) { print('E2', e instanceof TypeError); }
Object.defineProperty(Array.prototype, '1', { set: function (v) { print('setter', v); }, configurable: true });
print(f(new Set([7, 8])).join());
print(f([9]).join());
delete Array.prototype[1];
