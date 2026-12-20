// v>=97 lowered async functions the async-recovery prototype must NOT
// rebuild yet (docs/design-async-recovery.md AR-L2..AR-L5): try/catch and
// try/finally around await, `this`, `arguments`, a closure in the body and a
// default parameter. Each keeps the export-boot L1 shell and must stay equal.
function v(x) { return Promise.resolve(x); }
function bad(x) { return Promise.reject(new Error('bad ' + x)); }
async function caught(n) {
  try { await bad(n); print('no'); } catch (e) { print('caught', e.message); }
  return n;
}
async function fin(n) {
  try { return await v(n); } finally { print('fin', n); }
}
const obj = {
  k: 3,
  async m(x) { const y = await v(x); return this.k + y + arguments.length; },
};
async function closure(n) {
  const a = await v(n);
  const f = function () { return a + 1; };
  return f();
}
async function defaults(a, b = a + 1) {
  const c = await v(a);
  return b + c;
}
caught(1).then(function (r) { print('c', r); });
fin(2).then(function (r) { print('f', r); });
obj.m(4, 5).then(function (r) { print('m', r); });
closure(6).then(function (r) { print('cl', r); });
defaults(7).then(function (r) { print('d', r); });
print('sync');
