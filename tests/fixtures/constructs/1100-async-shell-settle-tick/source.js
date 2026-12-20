// 1100 (hunt11-1214): an async function whose generator body stays lowered
// (every v98/v99 async function; at v84-v96 one whose default parameter
// throws) keeps the spawnAsync driver inside an `async` shell. The shell must
// settle on the same microtask as the source async function: a value it
// returns before its first await fulfils at once, a throw before its first
// await rejects at once, so the handlers below interleave with the tick chain
// exactly as in the source. `return await <driver>` settled one tick late.
var L = [];
function T(m) { throw m; }
async function early(a = T("param")) { return a; }
async function bodyThrow(a) { T("body" + a); }
async function plain(a) { return "v" + a; }
async function oneAwait(a) { var b = await a; return b + "!"; }
async function caught(a) { try { await Promise.reject(a); } catch (e) { return "c" + e; } }
early().then(null, function (e) { L.push("rej-" + e); });
bodyThrow(1).then(null, function (e) { L.push("rej-" + e); });
plain(2).then(function (v) { L.push("ok-" + v); });
oneAwait(3).then(function (v) { L.push("ok-" + v); });
caught(4).then(function (v) { L.push("ok-" + v); });
Promise.resolve()
  .then(function () { L.push("t1"); })
  .then(function () { L.push("t2"); })
  .then(function () { L.push("t3"); })
  .then(function () { L.push("t4"); })
  .then(function () { print(L.join(" ")); });
