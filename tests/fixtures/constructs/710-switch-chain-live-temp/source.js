// Compare-chain switches whose case constant's register is read again
// (docs/specs/passes/10-switch-raise.md section 4a, rule C1 live temps):
// hermesc loads a case constant into a register for the `JStrictEqual`
// and then reuses that register, either as the arm's own value (a case
// returning its label) or further down (a later arm masking with the same
// number), so the store cannot be dropped and has to travel with the arms.
function role(r) {
  switch (r) {
    case 'button': return 'button';
    case 'checkbox': return 'checkbox';
    case 'combobox': return 'combobox';
    case 'heading': return 'header';
    case 'grid': return 'grid';
    case 'img': return 'image';
    case 'link': return 'link';
    default: return 'none:' + r;
  }
}
function work(tag, lanes) {
  switch (tag) {
    case 3: return 'root';
    case 5: return 'host';
    case 1:
      if (lanes & 1) return 'cls';
      return 'cls0';
    case 13: return 'susp' + (lanes & 1);
    case 19: return 'list' + (lanes & 4);
    default: return 'other' + tag;
  }
}
function kind(v) {
  let out = 0;
  switch (typeof v) {
    case 'number': out = v > 0 ? 1 : 2; break;
    case 'string': return 'string';
    case 'boolean': return 'boolean';
    default: out = 9;
  }
  return 'k' + out;
}
for (const r of ['button', 'checkbox', 'combobox', 'heading', 'grid', 'img', 'link', 'tab']) print('role', r, role(r));
for (const [t, l] of [[3, 0], [5, 1], [1, 1], [1, 2], [13, 3], [19, 4], [7, 0]]) print('work', t, l, work(t, l));
for (const v of [3, -1, 's', true, null, undefined]) print('kind', String(v), kind(v));
