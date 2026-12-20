// A read that can throw (a missing global: ReferenceError) between `await`
// and the end of a try in a v>=97 lowered async function
// (docs/design-async-recovery.md section 7, review F1): the read must stay
// inside the rebuilt try, so the catch catches it and the finally runs.
// (a) try/catch, (b) try/finally, (c) inner try/finally in an outer catch.
function v(x) { return Promise.resolve(x); }
async function refCatch() {
  try { await v(0); return missingGlobal; } catch (e) { return 'caught ' + e.name; }
}
async function refFin() {
  try { await v(0); return missingGlobal; } finally { print('refFin-fin'); }
}
async function refNested() {
  try { try { await v(0); return missingGlobal2; } finally { print('inner-fin'); } } catch (e) { print('outer', e.name); }
  return 'done';
}
refCatch().then(function (r) { print('rc', r); }, function (e) { print('rc rej', e.name); });
refFin().then(function (r) { print('rf', r); }, function (e) { print('rf rej', e.name); });
refNested().then(function (r) { print('rn', r); }, function (e) { print('rn rej', e.name); });
print('sync');
