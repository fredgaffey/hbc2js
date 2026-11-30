// array-literal §4a multi-statement elements: an element whose evaluation
// spans several statements, each defining a scratch register that is
// consumed exactly once, later in the same element, and dead afterwards —
// `r5 = o.em; r3 = "z"; a[3] = r5.on(r3, f)`. Folding the chain back into
// one element expression moves nothing observable past anything else.

// A -- POSITIVE: a subscription table, each element a method call whose
// receiver and string argument are reloaded into reused registers.
function subs(o, a, f1, f2, f3) {
  return [a, o.em.on("x", f1), o.em.on("y", f2), o.em.on("z", f3)];
}

// B -- POSITIVE: a style array whose second element is an object built
// from a property chain.
function anim(s, t) {
  return [t, { opacity: s.state.anim }];
}

// C -- POSITIVE: a descriptor table with a computed well-known-symbol key.
function table(fa, fb) {
  return [{ key: "sort", value: fa }, { key: Symbol.iterator, value: fb }];
}

// D -- POSITIVE: bit-field unpacking, each element an operator over a
// reused scratch register.
function rgba(c) {
  return [c >>> 24, (c & 0xff0000) >>> 16, (c & 0xff00) >>> 8, (c & 0xff) / 255];
}

// E -- control: inside a try, a throwing call in the middle of an
// element must leave the earlier scratch value observable to the handler;
// the result must still be right.
function guarded(o, g) {
  let n = 0;
  try {
    n = 1;
    const arr = [n, o.p.q(g(n))];
    return arr;
  } catch (e) {
    return [n, "caught"];
  }
}

const em = { on: function (k, f) { return k + f(); } };
print(JSON.stringify([
  subs({ em: em }, 0, function () { return 1; }, function () { return 2; }, function () { return 3; }),
  anim({ state: { anim: 7 } }, 1),
  table(1, 2).map(function (d) { return typeof d.key + d.value; }),
  rgba(0x11223344),
  guarded({ p: { q: function (v) { return v + 1; } } }, function (v) { return v; }),
  guarded({ p: null }, function (v) { return v; }),
]));
