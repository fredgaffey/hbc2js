// gen-lowered (spec 37 section 3.3 (b)): a user `throw` on the .next() path
// ends the generator; later calls see it done.
function* guard(x) {
  const v = yield 'ask';
  if (v === undefined) {
    throw new Error('no value for ' + x);
  }
  yield v * 2;
  throw 'done-' + x;
}
function* thrower(m) {
  print('thrower', m);
  yield 1;
  throw new TypeError(m);
}
// ---- driver ----
function show(e) {
  return e instanceof Error ? e.name + ':' + e.message : 'value:' + String(e);
}
function drive(label, it, script) {
  const out = [];
  for (let i = 0; i < script.length; i++) {
    const op = script[i][0];
    const v = script[i][1];
    try {
      out.push(op + '=' + JSON.stringify(it[op](v)));
    } catch (e) {
      out.push(op + '!' + show(e));
    }
  }
  print(label, out.join(' '));
}
drive('guard-missing', guard('g'), [['next'], ['next'], ['next']]);
drive('guard-value', guard('h'), [['next'], ['next', 4], ['next'], ['next']]);
drive('guard-throw', guard('i'), [['next'], ['throw', 'x'], ['next']]);
drive('thrower', thrower('bad'), [['next'], ['next'], ['next']]);
drive('thrower-return', thrower('ok'), [['next'], ['return', 'r'], ['next']]);
