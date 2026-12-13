// Two or more per-element defaults in one array assignment pattern. From
// HBC 98 on, hermesc wraps each default in its own abrupt-close try but
// merges their handlers into ONE close block at the function's tail
// (docs/specs/passes/16-destructure.md section 8.11): each handler copies
// its element's done flag into a shared register and falls (or jumps) into
// `if (!done) IteratorClose(it, true); throw e`. A logging iterable makes
// every next()/return() call observable. Throwing defaults are only called
// where the close is unobservable (array source or iterator already done):
// hermesc v84-v96 never close the iterator on a throwing default.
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
function two(xs) {
  let a, b;
  [a = d(1), b = d(2)] = xs;
  return 'two ' + a + ':' + b;
}
function gap(xs) {
  let a, b, c;
  [a = d(3), b, c = d(4)] = xs;
  return 'gap ' + a + ':' + b + ':' + c;
}
function three(xs) {
  let a, b, c;
  [a, b = d(5), c = d(6), ] = xs;
  return 'three ' + a + ':' + b + ':' + c;
}
function later(xs) {
  let a, b, c;
  [a = d(7), b = d(8), c = a + b] = xs;
  return 'later ' + a + ':' + b + ':' + c;
}
function throwsFirst(xs) {
  let a, b;
  try {
    [a = boom(1), b = d(9)] = xs;
  } catch (e) {
    return 'caught ' + e.message + ' ' + a + ':' + b;
  }
  return 'no throw ' + a + ':' + b;
}
function throwsSecond(xs) {
  let a, b;
  try {
    [a = d(10), b = boom(2)] = xs;
  } catch (e) {
    return 'caught ' + e.message + ' ' + a + ':' + b;
  }
  return 'no throw ' + a + ':' + b;
}
print(two([]));
print(two([0, 0]));
print(two(logged(0)));
print(two(logged(1)));
print(two(logged(3)));
print(gap([]));
print(gap([undefined, 1, 2]));
print(gap(logged(1)));
print(gap(logged(4)));
print(three([1]));
print(three(logged(2)));
print(later([]));
print(later([1, 2, 3]));
print(later(logged(2)));
print(throwsFirst([]));
print(throwsFirst([1]));
print(throwsFirst([1, 2]));
print(throwsSecond([]));
print(throwsSecond([1, 2]));
print(throwsSecond(logged(0)));
