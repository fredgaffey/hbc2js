// A loop body `h = mix(h, a(x)); h = mix(h, b(x));` inside a try whose catch
// reads `h`. When `b` throws, the catch must see the `h` written by the
// first statement. Hermes keeps `h` in one register, so the first store is
// only dead on the normal path; the exceptional edge into the catch reads it.
// Found by the app fuzzer (noReturn shape, HBC 94).
"use strict";
function mix(h, v) { return ((h ^ v) * 31 + 7) >>> 0; }
function fail(v) { const e = new Error("f"); e.v = v; throw e; }
function nr(a) {
  if (a < 0) fail(a);
  for (;;) { if (a > 16) return a; a += 5; }
}
function pick(a) {
  switch (a % 4) {
    case 0: return 1;
    case 1: return 2;
    case 2: fail(3);
    default: fail(4);
  }
}
function run(x) {
  let h = x | 0;
  for (let i = 0; i < 6; i++) {
    try { h = mix(h, nr(x - 0 * i)); h = mix(h, pick(x + i)); } catch (e) { h = mix(h, e.v); }
  }
  while (true) { if (h & 1 || h > 0) break; h = 1; }
  return h >>> 0;
}
// Same store, but the catch reads nothing: the read is after the handler.
function run2(x) {
  let h = x | 0;
  for (let i = 0; i < 6; i++) {
    try { h = mix(h, nr(x + i)); h = mix(h, pick(x + i)); } catch (e) { i++; }
    h = h ^ i;
  }
  return h >>> 0;
}
print(run(838));
print(run2(838));
print(run(3));
print(run(-2));
