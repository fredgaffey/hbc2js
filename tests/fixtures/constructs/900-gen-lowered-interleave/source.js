// gen-lowered (spec 37): straight-line yields with sent values, driven through
// every next/throw/return interleaving the rung must preserve, plus the
// re-entrancy trap and a generator method reading this/arguments.
function* steps(a) {
  const x = yield a;
  const y = yield x + 1;
  print('steps body', x, y);
  return x + y;
}
function show(e) {
  return e instanceof Error ? e.name + ':' + e.message : 'value:' + String(e);
}
function drive(label, script) {
  const it = steps(10);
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
drive('next-through', [['next'], ['next', 1], ['next', 2], ['next', 3]]);
drive('return-before-start', [['return', 'r0'], ['next', 1]]);
drive('throw-before-start', [['throw', 't0'], ['next', 1]]);
drive('return-at-first', [['next'], ['return', 'r1'], ['next', 5]]);
drive('throw-at-second', [['next'], ['next', 4], ['throw', 't1'], ['next', 6]]);
drive('after-done', [['next'], ['next', 1], ['next', 2], ['return', 'late'], ['throw', 'late-t']]);

let self;
function* reenter() {
  try {
    self.next();
  } catch (e) {
    print('reenter trap', e instanceof TypeError);
  }
  yield 1;
}
self = reenter();
print(JSON.stringify(self.next()), JSON.stringify(self.next()));

const o = {
  k: 3,
  *m(p) {
    yield this.k + p + arguments.length;
    yield arguments[1];
  },
};
print(JSON.stringify([...o.m(4, 5)]));
print(Object.getPrototypeOf(steps) === Object.getPrototypeOf(function* () {}));
