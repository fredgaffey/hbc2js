// try/catch around `await` in a v>=97 lowered async function
// (docs/design-async-recovery.md section 7, AR-L7): a rejected await caught
// by the catch, a throw after resumption caught, a catch that rethrows, and
// an uncaught path past the try. Each must be rebuilt as `async function`
// with a real try/catch at v98/v99 and print the same as the source.
function v(x) { return Promise.resolve(x); }
function bad(x) { return Promise.reject(new Error('bad ' + x)); }
async function caughtReject(n) {
  try { await bad(n); print('no'); } catch (e) { print('caught', e.message); }
  return n;
}
async function throwAfter(n) {
  try {
    const x = await v(n);
    if (x > 1) throw new Error('big ' + x);
    print('small', x);
  } catch (e) { print('c2', e.message); }
  return n + 1;
}
async function rethrows(n) {
  try { await bad(n); } catch (e) { throw new Error('re ' + e.message); }
  return 'unreached';
}
async function afterTry(n) {
  let s = 0;
  try { s = await v(n); } catch (e) { s = -1; }
  const t = await v(s + 1);
  print('after', s, t);
  return t;
}
caughtReject(1).then(function (r) { print('cr', r); });
throwAfter(1).then(function (r) { print('ta1', r); });
throwAfter(5).then(function (r) { print('ta5', r); });
rethrows(2).then(function () { print('no'); }, function (e) { print('rt', e.message); });
afterTry(3).then(function (r) { print('at', r); });
print('sync');
