// v>=97 lowered async functions that async-recovery rebuilds to await
// (docs/design-async-recovery.md): straight-line awaits with parameters,
// an await in an if, awaits in a loop, an uncaught rejection, an await-less
// async function, and interleaving with sync code and other promise jobs.
function v(x) { return Promise.resolve(x); }
function bad(x) { return Promise.reject(new Error('bad ' + x)); }
async function withParams(a, b) {
  const x = await v(a);
  print('wp', x, b);
  return x + b;
}
async function branchy(n) {
  let r = 0;
  if (n > 0) { r = await v(n); print('pos', r); } else { print('neg'); }
  return r;
}
async function loopy(n) {
  let s = 0;
  for (let i = 0; i < n; i++) { s += await v(i); print('loop i', i, s); }
  print('loop', s);
  return s;
}
async function rejects(n) {
  print('rejects start', n);
  const y = await bad(n);
  print('never', y);
  return y;
}
async function noAwait(n) {
  print('noAwait', n);
  return n * 2;
}
async function plainValue() {
  const a = await 5;
  const b = await null;
  print('plain', a, b);
  return [a, b].length;
}
withParams(1, 2).then(function (r) { print('r1', r); });
branchy(3).then(function (r) { print('r2', r); });
branchy(-1).then(function (r) { print('r3', r); });
loopy(3).then(function (r) { print('r4', r); });
rejects(7).then(function (r) { print('r5 ok', r); }, function (e) { print('r5 err', e.message); });
noAwait(4).then(function (r) { print('r6', r); });
plainValue().then(function (r) { print('r7', r); });
Promise.resolve().then(function () { print('tick 1'); }).then(function () { print('tick 2'); }).then(function () { print('tick 3'); });
print('sync', Object.getPrototypeOf(withParams).constructor.name, withParams.length, loopy.length);
