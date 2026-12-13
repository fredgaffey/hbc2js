// hunt12-1214 (try-clean exc attribution): a catch handler whose structured
// body contains a second try/catch, followed by code that reads the SECOND
// catch's exception. HBC 84/94/96 lay the second handler's Catch out after
// the nested region, so the decompiled read `r = __exc` sits in the first
// handler after the nested try. try-clean attributed that read to the outer
// handler only and deleted the nested `__exc = _exc2` copy as dead, so the
// second catch saw the first exception (`7,7` instead of `7,-1`).
"use strict";
function id(v) { return v; }
function seq(a, o) {
  var r = [];
  try { throw a; } catch (e) { r.push(e); }
  try { if (o) throw id(-1); } catch (e) { r.push(e); }
  return r.join();
}
function seq3(a, o) {
  var r = [];
  try { throw a; } catch (e) { r.push(e); }
  try { if (o) throw id(a + 1); } catch (e) { r.push(e); }
  try { if (o > 1) throw id(a + 2); } catch (e) { r.push(e); }
  return r.join();
}
function assigned(a, o) {
  var r = [], x = 0;
  try { throw a; } catch (e) { r.push(e); x = 1; }
  try { x = 2; if (o) throw (x = id(-5)); } catch (e) { r.push(e, x); }
  return r.join() + ";" + x;
}
var out = [];
for (var o of [0, 1, 2]) out.push(seq(7, o), seq3(10, o), assigned(3, o));
console.log(out.join("|"));
