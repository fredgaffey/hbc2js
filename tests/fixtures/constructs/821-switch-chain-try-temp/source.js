// Compare-chain switches under a `try` whose case-constant temp is read
// again (docs/specs/passes/10-switch-raise.md section 4a, live temps under a
// try): the raise moves the temp's store into its own arm, which is only
// sound when no handler, finaliser or later statement can see the register
// before overwriting it. `role` qualifies; `seen` reads the case constant's
// register after the try and so must stay unraised or keep the store.
function role(r, f) {
  try {
    switch (r) {
      case 'button': return 'button' + f(r);
      case 'checkbox': return 'checkbox' + f(r);
      case 'link': return 'link';
      default: return 'none:' + f(r);
    }
  } catch (e) {
    return 'err:' + r;
  }
}
function seen(tag, f) {
  let out = 'x';
  try {
    switch (tag) {
      case 3: out = f(3); break;
      case 5: out = 'five' + f(tag); break;
      case 8: return 'eight';
      default: out = f(tag);
    }
  } catch (e) {
    out = 'err' + tag;
  }
  return out;
}
const ok = (x) => '.' + x;
const bad = (x) => { if (x === 'checkbox' || x === 'tab' || x === 5) throw new Error('no'); return '!' + x; };
for (const r of ['button', 'checkbox', 'link', 'tab']) print('role', r, role(r, ok), role(r, bad));
for (const t of [3, 5, 8, 9]) print('seen', t, seen(t, ok), seen(t, bad));
