// Finding #37732 (Sweep 8): an array pattern whose later elements' registers
// are reused as scratch on a throwing path (an inline invariant's message
// concat) before the element is read on the normal path. The hole/dead
// proof must not treat a conditional redefinition as a kill.
function check(xs, k) {
  const [a, b, c, d] = xs;
  if (b.length !== k) throw new Error('bad ' + b.toString() + ' is ' + b.length);
  if (c.length !== k) throw new Error('bad ' + c.toString() + ' is ' + c.length);
  if (d.length !== k) throw new Error('bad ' + d.toString() + ' is ' + d.length);
  return [a, b.map(function (x) { return x + 1; }), c.map(function (x) { return x * 2; }), d.join('-')].join('|');
}
print('ok', check([7, [1, 2], [3, 4], [5, 6]], 2));
try { check([7, [1], [3, 4], [5, 6]], 2); } catch (e) { print('err', e.message); }
try { check([7, [1, 2], [3], [5, 6]], 2); } catch (e) { print('err', e.message); }
try { check([7, [1, 2], [3, 4], [5]], 2); } catch (e) { print('err', e.message); }
