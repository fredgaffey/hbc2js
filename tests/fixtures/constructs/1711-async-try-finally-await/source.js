// try/finally around `await` in a v>=97 lowered async function
// (docs/design-async-recovery.md section 7, AR-L7): finally on the normal
// and the rejected path, a return inside try with finally, and
// try/catch/finally. Rebuilt at v98/v99; same output as the source.
function v(x) { return Promise.resolve(x); }
function bad(x) { return Promise.reject(new Error('bad ' + x)); }
async function finNormal(n) {
  try { const x = await v(n); print('t', x); } finally { print('f', n); }
  return n;
}
async function finThrow(n) {
  try { await bad(n); print('no'); } finally { print('f2', n); }
  return 'unreached';
}
async function retInTry(n) {
  try { return await v(n * 10); } finally { print('fin', n); }
}
async function tcf(n) {
  try { await bad(n); } catch (e) { print('c', e.message); } finally { print('f3', n); }
  return n;
}
finNormal(1).then(function (r) { print('fn', r); });
finThrow(2).then(function () { print('no'); }, function (e) { print('ft', e.message); });
retInTry(3).then(function (r) { print('rt', r); });
tcf(4).then(function (r) { print('tcf', r); });
print('sync');
