// gen-lowered (spec 37): yields inside nested try/catch/finally, including a
// yield inside a finally and a finally that overrides the completion. At v>=97
// the source try is a handler-index slot plus a dispatch state, not a
// bytecode try region; every .return()/.throw() resume point is exercised.
function* g(log) {
  try {
    log.push('t0');
    yield 1;
    try {
      yield 2;
    } catch (e) {
      log.push('inner catch ' + e);
      yield 3;
    } finally {
      log.push('inner finally');
    }
    yield 4;
  } finally {
    log.push('outer finally');
    yield 5;
  }
  return 6;
}
function* override() {
  try {
    yield 'o1';
    return 'from try';
  } finally {
    return 'from finally';
  }
}
function run(make, label, script) {
  const log = [];
  const it = make(log);
  const out = [];
  for (let i = 0; i < script.length; i++) {
    const op = script[i][0];
    const v = script[i][1];
    try {
      out.push(op + '=' + JSON.stringify(it[op](v)));
    } catch (e) {
      out.push(op + '!' + String(e));
    }
  }
  print(label, out.join(' '), '|', log.join(','));
}
const N = ['next'];
run(g, 'next-through', [N, N, N, N, N, N]);
run(g, 'return@1', [N, ['return', 'R'], N, N]);
run(g, 'return@2', [N, N, ['return', 'R'], N, N]);
run(g, 'throw@2', [N, N, ['throw', 'X'], N, N, N, N]);
run(g, 'return@3', [N, N, ['throw', 'X'], ['return', 'R'], N, N]);
run(g, 'throw@3', [N, N, ['throw', 'X'], ['throw', 'Y'], N, N]);
run(g, 'throw@4', [N, N, N, ['throw', 'X'], N, N]);
run(g, 'return@5', [N, N, N, N, ['return', 'R'], N]);
run(g, 'throw@5', [N, N, N, N, ['throw', 'X'], N]);
run(override, 'override-next', [N, N, N]);
run(override, 'override-return', [N, ['return', 'R'], N]);
run(override, 'override-throw', [N, ['throw', 'X'], N]);
