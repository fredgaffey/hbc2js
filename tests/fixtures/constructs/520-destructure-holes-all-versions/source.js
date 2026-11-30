// Array-pattern holes at function-body scope, every version -- the v98/v99
// lowering discards the elided element's value (`__t[0];`) instead of
// staging it (docs/specs/passes/16-destructure.md §2.3). A logging iterable
// makes every next()/return() call observable, so the hole's iterator step
// and the close are both checked, not just the bound values.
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
function leadingHole(xs) {
  let b;
  [, b] = xs;
  return 'b=' + b;
}
function twoHoles(xs) {
  let a, d;
  [a, , , d] = xs;
  return a + '/' + d;
}
function trailingHole(xs) {
  let a;
  [a, ,] = xs;
  return 'a=' + a;
}
function skipMiddle(xs) {
  let a, c;
  [a, , c] = xs;
  return a + ':' + c;
}
print(leadingHole([1, 2, 3]));
print(leadingHole(logged(5)));
print(leadingHole(logged(1)));
print(twoHoles([1, 2, 3, 4, 5]));
print(twoHoles(logged(2)));
print(trailingHole(logged(4)));
print(trailingHole([]));
print(skipMiddle(logged(3)));
print(skipMiddle(logged(0)));
