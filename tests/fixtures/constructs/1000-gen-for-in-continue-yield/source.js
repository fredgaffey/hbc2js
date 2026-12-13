// hunt1-1214: a generator whose for-in body yields after a guarded
// `continue`. hermesc v84-v96 resume the enumeration at the loop head from
// the generator's resume switch, so the head block is printed twice; the
// for-in rung rewrote only the entry copy into `for (k in o)`, whose hidden
// enumerator never advances the index the resume copy reads, so the first
// key came back after the first yield.
function* skipNeg(o) {
  for (const k in o) {
    if (o[k] < 0) continue;
    yield k;
  }
  yield 'done';
}
function* skipNegBreak(o) {
  for (const k in o) {
    if (o[k] < 0) continue;
    if (o[k] > 100) break;
    yield k + '=' + o[k];
  }
  yield 'end';
}
function* outerSkip(rows) {
  outer: for (let i = 0; i < rows.length; i++) {
    for (const k in rows[i]) {
      if (rows[i][k] < 0) continue outer;
      yield i + k;
    }
    yield '|';
  }
}
print([...skipNeg({ a: 1, b: -1, c: 2 })].join());
print([...skipNeg({})].join());
print([...skipNegBreak({ a: 1, b: -1, c: 2, d: 200, e: 3 })].join());
print([...outerSkip([{ a: 1, b: 2 }, { c: -1, d: 1 }, { e: 1 }])].join());
