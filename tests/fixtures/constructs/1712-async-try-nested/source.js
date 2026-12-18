// Nested try around `await` in a v>=97 lowered async function
// (docs/design-async-recovery.md section 7, AR-L7): an inner catch that
// rethrows into an outer catch, and an inner try/finally inside an outer
// try/catch. Rebuilt at v98/v99; same output as the source.
function v(x) { return Promise.resolve(x); }
function bad(x) { return Promise.reject(new Error('bad ' + x)); }
async function nested(n) {
  try {
    try { await bad(n); } catch (e) { print('inner', e.message); throw new Error('again ' + n); }
  } catch (e) { print('outer', e.message); }
  return n;
}
async function innerFinally(n) {
  try {
    const a = await v(n);
    try { await bad(a); } finally { print('in-fin', a); }
  } catch (e) { print('out-catch', e.message); }
  return n + 100;
}
nested(1).then(function (r) { print('n', r); });
innerFinally(2).then(function (r) { print('if', r); });
print('sync');
