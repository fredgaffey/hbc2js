"use strict";
// Sweep 2026-11-29 :copy remainder. Each function used to print a copy of a
// register whose bytecode write the decompiler folds away:
//   this:     `rT = rN` into a `new`'s this-slot (CreateThisForNew folded),
//   iter:     `__hbc_iterClose(rN)` before an early return out of a native for...of,
//   sentinel: a read of the `undefined` sentinel the array destructure swallowed.
function Box(v) { this.v = v; }
function boxes(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(new Box(i), new Error("e" + i).message);
  return out.length;
}
function queue(a) {
  let q = a.queue;
  if (q === null) {
    q = { list: null, items: new Set([a.x]) };
    a.queue = q;
  } else {
    const s = new Box(a.y);
    q.items.add(s.v);
  }
  return q.items.size;
}
function has(o, k) {
  for (const x of o) { if (x === k) return true; }
  return false;
}
function closes() {
  let closed = 0;
  const it = { [Symbol.iterator]() { let i = 0; return { next() { return { value: i++, done: i > 5 }; }, return() { closed++; return {}; } }; } };
  return has(it, 2) + ":" + has(it, 9) + ":" + closed;
}
const pairs = [[1, 2], [3, undefined]];
const out = [];
pairs.forEach(([k, v]) => { out.push(k + ":" + v); });
const m = pairs.map(([k, v]) => [k, v !== undefined ? v : 0]);
print(boxes(3), queue({ queue: null, x: 1 }), queue({ queue: { items: new Set() }, y: 2 }), closes(), out.join(","), JSON.stringify(m));
