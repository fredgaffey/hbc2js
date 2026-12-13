// gen-lowered (spec 37 section 3.3 (a)): a source `if` that splits the resume
// arms -- both sides suspend at different states and rejoin at one state, one
// side returns early, and a fork inside one arm (no yield in the branches).
function* branchy(x) {
  print('start', x);
  if (x > 0) {
    const a = yield 'pos';
    print('pos got', a);
  } else {
    yield 'neg1';
    const b = yield 'neg2';
    print('neg got', b);
  }
  const c = yield 'join:' + x;
  return 'end:' + c;
}
function* forkEnd(x) {
  if (x) {
    yield 1;
    return 'early';
  }
  const y = yield 2;
  return 'late:' + y;
}
function* inArm(x) {
  const s = yield 0;
  let t;
  if (s === 'a') {
    t = x + 1;
  } else {
    t = x - 1;
  }
  print('inArm', t);
  return yield t;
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
drive('branchy-pos', branchy(1), [['next'], ['next', 'A'], ['next', 'C'], ['next']]);
drive('branchy-neg', branchy(-1), [['next'], ['next'], ['next', 'B'], ['next', 'C'], ['next']]);
drive('branchy-throw', branchy(-1), [['next'], ['next'], ['throw', 'boom'], ['next']]);
drive('branchy-return', branchy(2), [['next'], ['next', 'A'], ['return', 'r'], ['next']]);
drive('forkEnd-t', forkEnd(true), [['next'], ['next'], ['next']]);
drive('forkEnd-f', forkEnd(0), [['next'], ['next', 'y'], ['next']]);
drive('inArm-a', inArm(5), [['next'], ['next', 'a'], ['next', 'z'], ['next']]);
drive('inArm-b', inArm(5), [['next'], ['next', 'b'], ['return', 'q']]);
