// Array patterns whose stmt list is a loop or label body that leaves by a
// bare `continue` or a `break L` to an enclosing label: the list only parses
// inside that context, so destructure's parse check must judge it there
// (docs/specs/passes/16-destructure.md §8.3; destr4-1130 census
// "destructure produced unparseable output").
function pairs(map) {
  const out = [];
  for (const [k, vs] of map) {
    for (const v of vs) out.push(k + ':' + v);
  }
  return out.join(',');
}
function gradient(s, kind) {
  const out = [];
  outer: {
    const m = /^(\w+)-(\w+)$/.exec(s);
    if (!m) break outer;
    const [, a, b] = m;
    out.push(a === kind ? b.toUpperCase() : b);
  }
  return out.join('|');
}
function skip(entries) {
  let n = 0;
  for (let i = 0; i < entries.length; i++) {
    const [a, b] = entries[i];
    if (a > b) continue;
    n += b - a;
  }
  return n;
}
print(pairs(new Map([['x', [1, 2]], ['y', [3]]])));
print(gradient('linear-gradient', 'linear'));
print(gradient('nope', 'linear'));
print(skip([[1, 3], [5, 2], [2, 7]]));
