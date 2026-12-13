// A per-element default that throws while the iterator is still open
// (destr2-1213, docs/specs/passes/16-destructure.md section 8.10). JS says the
// throw closes the iterator (IteratorClose, `return()` is called); hermesc
// v84-v96 emit no abrupt-close try around a default, so their bytecode never
// calls `return()`, while HBC 98+ do. This file's printed output is the JS
// semantics (the HBC 98+ behaviour); the gate test checks every version's
// decompiled output against the Hermes VM run of that version's own bytecode
// (T2), which is the only check that holds at both behaviours. Literal
// defaults cannot throw and stay recovered everywhere.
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
function boom() { throw new Error('boom'); }
function attempt(f, xs, o) {
  try {
    return f(xs, o);
  } catch (e) {
    return 'threw ' + e.constructor.name;
  }
}
function callDefault(xs) {
  let a, b, c;
  [a, b = boom(), c] = xs;
  return 'call ' + a + ':' + b + ':' + c;
}
function getDefault(xs, o) {
  let a, b, c;
  [a, b = o.missing.x, c] = xs;
  return 'get ' + a + ':' + b + ':' + c;
}
function newDefault(xs, K) {
  let a, b, c;
  [a, b = new K(), c] = xs;
  return 'new ' + a + ':' + (typeof b) + ':' + c;
}
function literalDefault(xs) {
  let a, b, c;
  [a, b = 7, c] = xs;
  return 'lit ' + a + ':' + b + ':' + c;
}
function firstLiteral(xs) {
  let a, b;
  [a = 'x', b] = xs;
  return 'first ' + a + ':' + b;
}
print(attempt(callDefault, logged(3)));
print(attempt(callDefault, [1, 2, 3]));
print(attempt(getDefault, logged(3), {}));
print(attempt(getDefault, [1, undefined, 3], { missing: { x: 4 } }));
print(attempt(newDefault, logged(3), 5));
print(attempt(newDefault, [1, undefined], function K() {}));
print(literalDefault(logged(3)));
print(literalDefault([1]));
print(firstLiteral(logged(1)));
print(firstLiteral([]));
