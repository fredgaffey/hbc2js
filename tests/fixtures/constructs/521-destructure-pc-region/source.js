// Array rest and double leading holes at function-body scope. Hermes wraps
// the rest element's append in a pc-tracked try region (iterator close on
// abrupt completion, docs/specs/passes/16-destructure.md §8.1). A logging
// iterable makes every next()/return() call observable. The top-level site
// at the end stays refused (its region spans member-target stores).
function logged(n) {
  let i = 0;
  return {
    [Symbol.iterator]() {
      return {
        next() { i++; print('next', i); return { value: i * 10, done: i > n }; },
        return() { print('return', i); return {}; },
      };
    },
  };
}
function headTail(xs) {
  let h, t;
  [h, ...t] = xs;
  return h + ':' + t.join(',');
}
function onlyRest(xs) {
  let t;
  [...t] = xs;
  return t.length + '|' + t.join(',');
}
function holeThenRest(xs) {
  let a, t;
  [a, , ...t] = xs;
  return a + ';' + t.join(',');
}
function twoLeading(xs) {
  let c;
  [, , c] = xs;
  return 'c=' + c;
}
print(headTail([4, 5, 6]));
print(headTail(logged(3)));
print(headTail([]));
print(onlyRest(logged(2)));
print(onlyRest('abc'));
print(holeThenRest(logged(5)));
print(holeThenRest(logged(1)));
print(twoLeading(logged(4)));
print(twoLeading(logged(1)));
print(twoLeading([1, 2, 3]));
var p, q;
[p, q] = logged(3);
print('top', p, q);
