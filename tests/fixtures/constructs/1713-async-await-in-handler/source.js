// `await` inside catch and inside finally in a v>=97 lowered async function
// (docs/design-async-recovery.md section 7, AR-L7). Rebuilt at v98/v99;
// same output as the source.
function v(x) { return Promise.resolve(x); }
function bad(x) { return Promise.reject(new Error('bad ' + x)); }
async function awaitInCatch(n) {
  try { await bad(n); } catch (e) { const y = await v(e.message.length); print('cy', y); }
  return n;
}
async function awaitInFinally(n) {
  try { print('body', n); await v(n); } finally { const z = await v(n * 2); print('fz', z); }
  return n;
}
async function awaitInFinallyThrow(n) {
  try { await bad(n); } finally { const z = await v(n * 3); print('fz3', z); }
}
awaitInCatch(1).then(function (r) { print('ac', r); });
awaitInFinally(2).then(function (r) { print('af', r); });
awaitInFinallyThrow(3).then(function () { print('no'); }, function (e) { print('aft', e.message); });
print('sync');
