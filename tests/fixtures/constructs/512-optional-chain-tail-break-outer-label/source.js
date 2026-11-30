"use strict";
// optional-chain: a chain whose short-circuit and tail `break L` target a
// label that is not the block directly around the chain's statement list.
// hermesc (v84-v99) gives every chain its own join block, so these shapes
// structure as `L1: { ...; break L1 }` and stay folded; the outer-label case
// itself is pinned at AST level in tests/gate/passes/optional-chain.test.ts.
function f(c, a, d) {
  var r = c ? a?.b : d;
  return r;
}
function g(c, a, d) {
  var r = c ? a?.b?.c : (d ?? 7);
  return String(r);
}
function h(c, a) {
  var r;
  if (c) {
    r = a?.b;
  } else {
    r = "else";
  }
  return r;
}
function k(c, a, d) {
  return (c && a?.x) || d?.y || "none";
}
print([
  f(true, { b: 1 }, 2), f(true, null, 2), f(false, null, 2),
  g(true, { b: { c: 3 } }, 4), g(true, null, 4), g(false, null, null),
  h(true, { b: 5 }), h(true, undefined), h(false, null),
  k(true, { x: 6 }, null), k(true, null, { y: 8 }), k(false, null, null),
].join(","));
