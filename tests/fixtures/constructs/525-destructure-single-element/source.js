// Single-element array patterns. With only one step, hermesc never keeps
// the iterator's next method in a register: the first step reads the begin
// tuple directly (`__t = iterNext(__t[0], __t[1])`), so there are no
// iterator/next-method tuple reads after the begin. destructure must still
// recover the pattern (docs/specs/passes/16-destructure.md §8.5;
// destr6-1130 census "begin directly followed by the step").
function one(xs) {
  const [a] = xs;
  return a;
}
function oneUse(xs, k) {
  const [a] = xs;
  return k + a;
}
function oneThen(xs) {
  const [a] = xs;
  const [b] = a;
  return b;
}
function oneShort(xs) {
  const [a] = xs;
  return a === undefined ? 'none' : a;
}
function* gen() {
  yield 7;
  yield 8;
}
print(one([1, 9]) + ':' + oneUse([2], 3) + ':' + oneThen([[4, 5]]));
print(oneShort([]) + ':' + oneShort(gen()) + ':' + one('xy'));
