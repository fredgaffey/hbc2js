// try around `await` in v>=97 lowered async functions whose handler
// structure the async rebuild does not prove (docs/design-async-recovery.md
// AR-L7): a try/catch around an await inside a loop, a try/finally around
// an await with a `break` out of a loop, and a `continue` out of a catch.
// Each keeps the export-boot L1 shell and must stay equal to the source.
function v(x) { return Promise.resolve(x); }
function bad(x) { return Promise.reject(new Error('bad ' + x)); }
async function loopCatch(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    try { s += await (i % 2 ? bad(i) : v(i)); } catch (e) { s += 100; }
  }
  return s;
}
async function loopFinallyBreak(n) {
  let i = 0;
  while (true) {
    try { if (await v(i) >= n) break; } finally { print('lf', i); }
    i++;
  }
  return i;
}
async function catchContinue(n) {
  let k = 0;
  for (let i = 0; i < n; i++) {
    try { await bad(i); } catch (e) { k++; continue; }
    print('never');
  }
  return k;
}
loopCatch(4).then(function (r) { print('lc', r); });
loopFinallyBreak(2).then(function (r) { print('lfb', r); });
catchContinue(3).then(function (r) { print('cc', r); });
print('sync');
