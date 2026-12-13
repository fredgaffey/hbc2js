// A per-element default followed by a rest element in one array assignment
// pattern. From HBC 98 on, hermesc merges the default's abrupt-close handler
// with the rest loop's into ONE close block at the function's tail
// (docs/specs/passes/16-destructure.md section 8.11). A logging iterable
// makes every next()/return() call observable. Throwing defaults are only
// called where the close is unobservable (array source or iterator already
// done): hermesc v84-v96 never close the iterator on a throwing default.
function logged(n) {
  let i = 0;
  return {
    [Symbol.iterator]() {
      return {
        next() { i++; print('next', i); return { value: i === 2 ? undefined : i * 10, done: i > n }; },
        return() { print('return', i); return {}; },
      };
    },
  };
}
function d(v) { print('d', v); return v; }
function boom(tag) { throw new Error('boom ' + tag); }
function head(xs) {
  let a, r;
  [a = d(1), ...r] = xs;
  return 'head ' + a + ' [' + r.join(',') + ']';
}
function second(xs) {
  let a, b, r;
  [a, b = d(2), ...r] = xs;
  return 'second ' + a + ':' + b + ' [' + r.join(',') + ']';
}
function twoThenRest(xs) {
  let a, b, r;
  [a = d(3), b = d(4), ...r] = xs;
  return 'twoThenRest ' + a + ':' + b + ' [' + r.join(',') + ']';
}
function throwing(xs) {
  let a, r;
  try {
    [a = boom(1), ...r] = xs;
  } catch (e) {
    return 'caught ' + e.message + ' ' + a + ' ' + r;
  }
  return 'no throw ' + a + ' [' + r.join(',') + ']';
}
print(head([]));
print(head([5, 6, 7]));
print(head([undefined, 6]));
print(head(logged(0)));
print(head(logged(3)));
print(second([1]));
print(second(logged(2)));
print(second(logged(4)));
print(twoThenRest([]));
print(twoThenRest([1, 2, 3]));
print(twoThenRest(logged(1)));
print(throwing([]));
print(throwing([1, 2]));
