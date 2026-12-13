// gen-lowered (spec 37): yield* at v>=97 is an inlined delegation loop
// (GetIterator, next/throw/return forwarding, IteratorClose). Exercises the
// delegate's return value, throw caught by the delegate, return through the
// delegate's finally, a delegate with no throw() and one with no return().
function* inner(log) {
  try {
    const a = yield 'i1';
    log.push('a=' + a);
    yield 'i2';
    return 'iret';
  } catch (e) {
    log.push('inner caught ' + e);
    yield 'icatch';
    return 'iret2';
  } finally {
    log.push('inner finally');
  }
}
function* outer(log) {
  const r = yield* inner(log);
  log.push('r=' + r);
  yield 'o-after';
  yield* [10, 20];
  return 'oret';
}
function run(label, script) {
  const log = [];
  const it = outer(log);
  const out = [];
  for (let i = 0; i < script.length; i++) {
    const op = script[i][0];
    const v = script[i][1];
    try {
      out.push(op + '=' + JSON.stringify(it[op](v)));
    } catch (e) {
      out.push(op + '!' + (e instanceof TypeError ? 'TypeError' : String(e)));
    }
  }
  print(label, out.join(' '), '|', log.join(','));
}
const N = ['next'];
run('next-through', [N, ['next', 'A'], N, N, N, N, N, N]);
run('throw@i1', [N, ['throw', 'X'], N, N, N]);
run('return@i1', [N, ['return', 'R'], N]);
run('throw@array', [N, ['next', 'A'], N, N, N, ['throw', 'X'], N]);

const noThrow = {
  [Symbol.iterator]() { return this; },
  next(v) { return { value: 'n' + v, done: false }; },
  return(v) { print('noThrow.return called'); return { value: v, done: true }; },
};
function* toNoThrow() { yield* noThrow; }
const t = toNoThrow();
print(JSON.stringify(t.next('a')));
try { t.throw('x'); } catch (e) { print('no-throw delegate', e instanceof TypeError); }
print(JSON.stringify(t.next()));

const noReturn = {
  [Symbol.iterator]() { return this; },
  next() { return { value: 1, done: false }; },
};
function* toNoReturn() { const r = yield* noReturn; print('unreached', r); }
const u = toNoReturn();
print(JSON.stringify(u.next()), JSON.stringify(u.return('rv')), JSON.stringify(u.next()));
