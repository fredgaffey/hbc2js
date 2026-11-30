// Sweep 7 (docs/SWEEP-2026-11-26.md): an array pattern whose element is a
// closure-captured binding (`_eN_k`) while the element's REGISTER is read
// again after the pattern (a hooks-style deps array `[on, setOn]`). hermesc
// keeps the element value in a register, stores it to the environment, and
// later reads the register; the destructure pass must not drop that write.
function makeState(init) {
  let v = init;
  return [v, function set(x) { v = x; print('set', x); }];
}
function remember(fn, deps) {
  print('deps', deps.length, typeof deps[0], typeof deps[1]);
  return fn;
}
function useToggle(init) {
  const [on, setOn] = makeState(init);
  return remember(function toggle() { setOn(!on); return on; }, [on, setOn]);
}
function pair(xs) {
  const [a, b] = xs;
  const f = function () { return a + b; };
  return [a, b, f()].join(',');
}
const t = useToggle(false);
print('toggle', t());
print('pair', pair([3, 4]));
print('pair', pair('xy'));
