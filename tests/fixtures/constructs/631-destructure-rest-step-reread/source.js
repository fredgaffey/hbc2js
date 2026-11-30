// Sweep 7 (docs/SWEEP-2026-11-26.md, findings #37633): an array rest
// pattern `[h, ...t] = xs` whose rest loop's step register (`r = 1`) hermesc
// reuses later as the start index of an array spread `[x, ...t]`. The
// destructure pass deleted the rest loop with its `= 1` write, so the later
// `__hbc_b_arraySpread(arr, t, r)` read a never-written register.
function isNum(x) { return typeof x === "number"; }
function parse(xs) {
  const [h, ...t] = xs;
  if (!h || isNaN(Number(h)) || !t.every(isNum)) return null;
  return [Number(h), ...t];
}
print(JSON.stringify(parse(["4", 5, 6])));
print(JSON.stringify(parse(["7"])));
print(JSON.stringify(parse(["x", 1])));
print(JSON.stringify(parse([])));
