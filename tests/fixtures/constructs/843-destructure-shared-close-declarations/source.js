// Shared abrupt-close handlers (docs/specs/passes/16-destructure.md section
// 8.11) in the other pattern positions: a `let` declaration, a parameter
// pattern, a function with an unrelated try/catch around the pattern, and
// a default that reads a captured binding. A logging iterable makes every
// next()/return() call observable. Throwing defaults are only called where
// the close is unobservable: hermesc v84-v96 never close the iterator on a
// throwing default.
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
function decl(xs) {
  let [a = d(1), b = d(2)] = xs;
  return 'decl ' + a + ':' + b;
}
function param([a = d(3), b = d(4)]) {
  return 'param ' + a + ':' + b;
}
function declRest(xs) {
  const [a = d(5), ...r] = xs;
  return 'declRest ' + a + ' [' + r.join(',') + ']';
}
function captured(xs) {
  let a, b;
  const peek = () => print('peek', a, b);
  [a = d(6), b = d(7)] = xs;
  peek();
  return 'captured ' + a + ':' + b;
}
function guarded(xs) {
  let a, b;
  try {
    [a = d(8), b = boom(3)] = xs;
    return 'no throw ' + a + ':' + b;
  } catch (e) {
    return 'guarded ' + e.message + ' ' + a + ':' + b;
  } finally {
    print('finally');
  }
}
print(decl([]));
print(decl(logged(0)));
print(decl(logged(3)));
print(param([]));
print(param(logged(1)));
print(declRest([]));
print(declRest(logged(3)));
print(captured([]));
print(captured(logged(3)));
print(guarded([]));
print(guarded([1, 2]));
print(guarded(logged(1)));
