// Compare-chain switches whose carried case-constant store is dead in some
// arms (docs/specs/passes/10-switch-raise.md section 4a, dead carried
// copies): hermesc loads a number into a register for one case and a later
// arm reuses it, so the raise carries the store into every later arm; arms
// that never read it before returning or overwriting it drop the copy, arms
// that read it (directly or after falling through) keep it. `platform`
// re-reads its subject from a property before every compare and must stay an
// `if` chain (a getter may return a different value each time).
function mask(tag, lanes) {
  switch (tag) {
    case 2: return 'a';
    case 7:
      if (lanes & 8) return 'b';
      return 'c';
    case 11: return 'd' + (lanes & 8);
    case 12: return 'e' + (lanes & 16);
    case 14: return 'f';
    default: return 'z' + tag;
  }
}
function fall(tag, x) {
  let out = 0;
  switch (tag) {
    case 2: out = x & 8; break;
    case 7: out = x + 1;
    case 9: out = out | 8; break;
    case 30: return 's';
    default: out = -1;
  }
  return out * 2;
}
function platform(env) {
  if (env.OS === 'ios') return 1;
  else if (env.OS === 'android') return 2;
  else if (env.OS === 'web') return 3;
  return 0;
}
for (const [t, l] of [[2, 0], [7, 8], [7, 0], [11, 9], [12, 17], [14, 0], [5, 0]]) print('mask', t, l, mask(t, l));
for (const [t, x] of [[2, 12], [7, 3], [9, 0], [30, 0], [4, 1]]) print('fall', t, x, fall(t, x));
let n = 0;
const flip = { get OS() { n++; return n === 2 ? 'android' : 'web'; } };
print('platform', platform({ OS: 'ios' }), platform({ OS: 'android' }), platform({ OS: 'web' }), platform({ OS: 'x' }), platform(flip));
