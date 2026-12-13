// huntb-1214: an empty array pattern still runs GetIterator and IteratorClose
// (`var [] = it` calls it.return()). From HBC 98, hermesc emits
// `IteratorBegin rN, rN` (destination == source) when the next method is dead;
// the VM writes the source/next operand first and the iterator last, so rN
// holds the iterator. The emitter assigned the two outputs in the opposite
// order, so the following IteratorClose closed the next method (a no-op) and
// the iterator's return() was never called.
"use strict";
var log = [];
function mk(tag) {
  var i = 0;
  return {
    [Symbol.iterator]() {
      log.push(tag + ":open");
      return {
        next() { log.push(tag + ":next"); return { value: i++, done: false }; },
        return() { log.push(tag + ":return"); return {}; },
      };
    },
  };
}
var [] = mk("top");
print(log.join(","));
log = [];
function f(src) {
  var [] = src;
  return log.join(",");
}
print(f(mk("fn")));
log = [];
function g(src) {
  [] = src;
  var [a] = mk("one");
  return a + " " + log.join(",");
}
print(g(mk("asg")));
log = [];
var arr = [1, 2];
var [] = arr;
print(f(arr), arr.length);
try {
  var [] = null;
} catch (e) {
  print("null:", e instanceof TypeError);
}
