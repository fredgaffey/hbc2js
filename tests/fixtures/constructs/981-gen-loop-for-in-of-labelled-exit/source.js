// liveness-review B (restructure.ts): a generator whose loop carries a yield
// (a back edge the generator rungs close with a `while (true)`) and whose body
// holds a for-in / for-of that leaves through a labelled `continue`/`break` of
// the outer loop -- an exit the restructurer's child-list walk does not enter.
function* skipNegOf(rows) {
  const out = [];
  outer: for (let i = 0; i < rows.length; i++) {
    const tag = yield i;
    for (const x of rows[i]) {
      if (x < 0) continue outer;
      if (x > 100) break outer;
      out.push(x);
    }
    out.push(tag === undefined ? '|' : tag);
  }
  return out.join(',');
}
function* skipNegIn(rows) {
  const out = [];
  outer: for (let i = 0; i < rows.length; i++) {
    const tag = yield i;
    for (const k in rows[i]) {
      if (rows[i][k] < 0) continue outer;
      if (rows[i][k] > 100) break outer;
      out.push(k + '=' + rows[i][k]);
    }
    out.push(tag === undefined ? '|' : tag);
  }
  return out.join(',');
}
function drive(label, it, sends) {
  const out = [];
  for (let i = 0; i < sends.length; i++) {
    const r = it.next(sends[i]);
    out.push(JSON.stringify(r.value) + (r.done ? '!' : ''));
    if (r.done) break;
  }
  print(label, out.join(' '));
}
const rows = [[1, 2], [3, -1, 4], [5], [6, 200, 7], [8]];
drive('of', skipNegOf(rows), [undefined, 'a', 'b', 'c', 'd', 'e', 'f']);
drive('of-empty', skipNegOf([]), [undefined, 'x']);
drive('in', skipNegIn([{ a: 1, b: 2 }, { c: -1, d: 4 }, { e: 5 }, { f: 200 }]), [undefined, 'p', 'q', 'r', 's', 't']);
drive('in-plain', skipNegIn([{ a: 1 }, {}]), [undefined, undefined, undefined, undefined]);
