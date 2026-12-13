// gen-lowered (spec 37 section 3.3 (c)): back edges -- a counted loop, an
// infinite loop left by return, nested loops, and a loop followed by a yield.
function* counterLoop(max) {
  let acc = '';
  for (let i = 0; i < max; i++) {
    const s = yield i;
    acc += s === undefined ? '.' : s;
  }
  return acc;
}
function* whileTrue() {
  let n = 0;
  while (true) {
    const cmd = yield n;
    if (cmd === 'stop') {
      return 'stopped at ' + n;
    }
    n += cmd === undefined ? 1 : cmd;
  }
}
function* nested(r, c) {
  for (let i = 0; i < r; i++) {
    for (let j = 0; j < c; j++) {
      yield i + ':' + j;
    }
    yield 'row' + i;
  }
  return 'grid';
}
function* afterLoop(n) {
  let i = 0;
  while (i < n) {
    yield i;
    i++;
  }
  const z = yield 'after';
  return z;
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
drive('counterLoop', counterLoop(3), [['next'], ['next', 'x'], ['next'], ['next', 'y'], ['next']]);
drive('counterLoop-0', counterLoop(0), [['next'], ['next']]);
drive('counterLoop-throw', counterLoop(3), [['next'], ['throw', 'e'], ['next']]);
drive('whileTrue', whileTrue(), [['next'], ['next'], ['next', 5], ['next', 'stop'], ['next']]);
drive('whileTrue-return', whileTrue(), [['next'], ['return', 'r'], ['next']]);
print(JSON.stringify([...nested(2, 2)]), JSON.stringify([...nested(0, 3)]));
drive('afterLoop', afterLoop(2), [['next'], ['next'], ['next'], ['next', 'Z'], ['next']]);
drive('afterLoop-0', afterLoop(0), [['next'], ['next', 'W']]);
