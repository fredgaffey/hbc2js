// Compare-chain switches (catalogue row 6): sparse numbers, strings, a
// default in the middle with fall-through on both sides, a duplicate case
// (first match wins), a discriminant with side effects (evaluated once), a
// switch inside a loop using break and continue, and a nested switch.
function sparse(n) {
  let out = [];
  switch (n) {
    case 7:
      out.push('seven');
    case 70:
      out.push('seventy');
      break;
    default:
      out.push('dflt');
    case 700:
      out.push('seven-hundred');
      break;
    case 7000:
      return 'big';
    case 7:
      out.push('dup-seven');
      break;
  }
  return out.join('+');
}
function word(s) {
  switch (s) {
    case 'alpha': return 1;
    case 'beta':
    case 'gamma': return 2;
    case 'delta': break;
    default: return -1;
  }
  return 4;
}
let reads = 0;
function next() { reads++; return reads % 3; }
const box = { get k() { reads += 10; return 'b'; } };
function effects() {
  let r = '';
  switch (next()) { case 0: r += 'z'; break; case 1: r += 'o'; break; case 2: r += 't'; break; }
  switch (box.k) { case 'a': r += 'A'; break; case 'b': r += 'B'; case 'c': r += 'C'; break; default: r += 'D'; }
  return r + ':' + reads;
}
function loop(xs) {
  let acc = 0;
  for (let i = 0; i < xs.length; i++) {
    switch (xs[i]) {
      case 1: acc += 1; break;
      case 5: continue;
      case 9: acc += 100;
      case 11: acc += 1000; break;
      default: acc -= 1;
    }
    acc *= 2;
  }
  return acc;
}
function nested(a, b) {
  switch (a) {
    case 1:
      switch (b) { case 'x': return 'a1x'; case 'y': return 'a1y'; default: return 'a1?'; }
    case 2: return 'a2';
    case 3:
      switch (b) { case 'x': return 'a3x'; case 'z': break; default: return 'a3?'; }
      return 'a3z';
    default: return 'a?';
  }
}
for (const n of [7, 70, 700, 7000, 8]) print('sparse', n, sparse(n));
for (const s of ['alpha', 'beta', 'gamma', 'delta', 'eps']) print('word', s, word(s));
for (let i = 0; i < 4; i++) print('effects', effects());
print('loop', loop([1, 5, 9, 11, 3, 1, 5]));
for (const [a, b] of [[1, 'x'], [1, 'y'], [1, 'q'], [2, 'x'], [3, 'x'], [3, 'z'], [3, 'w'], [4, 'x']]) print('nested', a, b, nested(a, b));
