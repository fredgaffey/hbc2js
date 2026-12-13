// Per-element defaults in an array assignment pattern. From HBC 98 on,
// hermesc wraps each default's evaluation in an abrupt-close try: a throw
// from the default closes the iterator (IteratorClose, unless it is done)
// and rethrows (docs/specs/passes/16-destructure.md section 8.9). A logging
// iterable makes every next()/return() call observable. `throwing` is only
// called where the close is unobservable: hermesc v84-v96 never close the
// iterator on a throwing default, so a logged open iterator would make the
// bytecode itself diverge from this file's semantics at those versions.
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
function boom() { throw new Error('boom'); }
function only(xs) {
  let a;
  [a = d(5)] = xs;
  return 'only ' + a;
}
function middle(xs) {
  let a, b, c;
  [a, b = d(2), c] = xs;
  return 'middle ' + a + ':' + b + ':' + c;
}
function firstThen(xs) {
  let a, b;
  [a = d(1), b] = xs;
  return 'firstThen ' + a + ':' + b;
}
function twoDefaults(xs) {
  let a, b;
  [a = d(7), b = a + 1] = xs;
  return 'two ' + a + ':' + b;
}
function throwing(xs) {
  let a, b, c;
  try {
    [a, b = boom(), c] = xs;
  } catch (e) {
    return 'caught ' + e.message + ' ' + a;
  }
  return 'no throw ' + a + ':' + b + ':' + c;
}
print(only([]));
print(only([3]));
print(only(logged(0)));
print(middle([1]));
print(middle([1, 9, 8]));
print(middle(logged(3)));
print(firstThen([]));
print(firstThen(logged(1)));
print(twoDefaults([]));
print(twoDefaults([undefined, 4]));
print(twoDefaults(logged(2)));
print(throwing(logged(1)));
print(throwing([1, 2, 3]));
