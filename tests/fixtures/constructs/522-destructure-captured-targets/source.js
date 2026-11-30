// Array patterns whose targets are closure-captured bindings (the emitter
// names them `_eN_k`, not registers): the commit to each target is a visible
// store, so its order against the next iterator step matters
// (docs/specs/passes/16-destructure.md §8.2). `guarded` stays lowered at
// v94+ (its close step is inlined into the enclosing `if` block).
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
function guarded(xs) {
  let a, b;
  if (xs) {
    [a, b] = xs;
  }
  return a + '/' + b;
}
function captured(xs) {
  const [a, b] = xs;
  return function () { return a + '|' + b; };
}
function reuse(xs) {
  let p = xs;
  const [a, b] = p;
  p = a;
  return p + '-' + b;
}
function three(xs) {
  let [a, b, c] = xs;
  return [a, b, c].join(',');
}
print(guarded([1, 2, 3]));
print(guarded(logged(1)));
print(guarded(null));
print(captured([7, 8])());
print(captured(logged(3))());
print(reuse([4, 5]));
print(reuse(logged(0)));
print(three(logged(2)));
print(three([1]));
