// Destructuring sites whose labeled-block run shares a label *name* with
// a nested function declaration in the same statement list (each function
// numbers its labels from L0). A break inside that function never targets
// the run's labels, so destructure's label-escape check must resolve each
// break to its nearest enclosing label within one function, not match by
// name (docs/specs/passes/16-destructure.md §8.4; destr5-1130 census
// label-escape).
function makeArr(xs) {
  const [a, b] = xs;
  function pick(o) {
    if (o === undefined) return a;
    return o.v === undefined ? b : o.v;
  }
  return [pick, pick];
}
function makeObj(opts) {
  const { iterations = -1, reset = true } = opts;
  function step(o) {
    if (o === undefined) return iterations;
    return o.v === undefined ? reset : o.v;
  }
  return [step, step];
}
const [p] = makeArr([3, 4]);
print(p() + ':' + p({}) + ':' + p({ v: 9 }));
const [s] = makeObj({});
print(s() + ':' + s({}) + ':' + s({ v: 9 }));
const [t] = makeObj({ iterations: 5, reset: false });
print(t() + ':' + t({}));
