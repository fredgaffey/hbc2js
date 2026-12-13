// liveness-review-1213 (L2/L3): a catch that can `break`/`continue` out
// BEFORE its own top-level store of `h` (`catch (e) { if (c) break; h = ...; }`)
// hands the try block's intermediate `h` to the code after the loop. HBC 98/99
// keep the intermediate in a temp and `Mov` it into `h`'s register between the
// two calls; that Mov is dead on the normal path (the second call overwrites
// it), but the break edge reads it. expr-rebuild credited the handler's store
// as a kill for the whole continuation and folded the Mov away.
"use strict";
function mix(h, v) { return ((h ^ v) * 31 + 7) >>> 0; }
function fail(v) { const e = new Error("f"); e.v = v; throw e; }
function nr(a) { if (a < 0) fail(a); return a + 1; }
function pick(a) { if (a % 3 === 2) fail(a); return a & 7; }
// catch { if (c) break; h = ...; }: the break skips the handler's store.
function brk(x) {
  let h = x | 0;
  for (let i = 0; i < 6; i++) {
    try { h = mix(h, nr(x + i)); h = mix(h, pick(x + i)); } catch (e) { if (e.v > 4) break; h = e.v; }
    h = h ^ i;
  }
  return h >>> 0;
}
// catch { if (c) { h = ...; continue; } throw e; }: last statement throws.
function cont(x) {
  let h = x | 0;
  let i = 0;
  while (i < 6) {
    i++;
    try { h = mix(h, nr(x + i)); h = mix(h, pick(x + i)); } catch (e) { if (e.v < 100) { h = h + 1; continue; } throw e; }
    h = h ^ i;
  }
  return h >>> 0;
}
// Temp-shaped: a value computed into a variable that the normal path overwrites.
function tmp(x) {
  let r = 0;
  L: for (let i = 0; i < 4; i++) {
    try { r = x * 3 + i; r = pick(r) + 1; } catch (e) { if (i > 1) break L; r = -1; }
  }
  return r;
}
function tmp2(x) {
  let r = 0, i = 0;
  while (i < 4) {
    i++;
    try { r = x * 3 + i; r = pick(r) + 1; } catch (e) { if (i > 1) { continue; } throw e; }
    r = r + 100;
  }
  return r;
}
function show(f, x) { try { print(f(x)); } catch (e) { print("t", e.v); } }
for (const x of [1, 2, 3, 5, 8, 838]) { show(brk, x); show(cont, x); show(tmp, x); show(tmp2, x); }
