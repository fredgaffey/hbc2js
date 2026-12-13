// hunt6-1214: a parameter default that assigns an earlier parameter. The
// default-params rung collapsed the default into an IIFE with its own `let`
// for every register it wrote, so the write to the earlier parameter's
// register landed in the IIFE's shadow and the body read the stale value.
function setsEarlier(a, b = (a = 3)) {
  return a + ':' + b;
}
function bumpsEarlier(a, b = (a += 10, a * 2)) {
  return a + ':' + b;
}
function setsTwo(a, b, c = (a = b, b = 'z', a + b)) {
  return [a, b, c].join(',');
}
print(setsEarlier(1), setsEarlier(1, 2));
print(bumpsEarlier(1), bumpsEarlier(1, 5));
print(setsTwo('x', 'y'), setsTwo('x', 'y', 'w'));
