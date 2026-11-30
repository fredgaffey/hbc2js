// array-literal §4a (element absorption): Hermes evaluates each non-constant
// element into a scratch register and stores it at once; a scratch register
// freed by one element's store is reused by the next element, so the run is
// `a[0] = r0; r0 = E1; a[1] = r0; r0 = E2; a[2] = r0; ...`. No interleaved
// `r0 = E` can be hoisted (r0 was already read by an earlier store), but each
// is dead right after its own store, so E itself is the element.

// A -- POSITIVE: a class-descriptor table (one object per element, the
// dominant real shape), the array then handed to a call.
function describe(make, run, stop) {
  return make("Widget", [
    { key: "run", value: run },
    { key: "stop", value: stop },
    { key: "both", value: function () { return run() + stop(); } },
  ]);
}

// B -- POSITIVE: a parameter reload as the last element, then `return`.
function reload(a1, a2, a3) {
  const t = a1 + 1;
  return [a1, t, a2, a3];
}

// C -- NEGATIVE control: the element's register is a source variable read
// after the literal, so its definition is NOT dead and must not be absorbed.
function liveTemp(a) {
  let x = 0;
  const arr = [a, (x = a * 2), a + 3];
  return arr.length + x;
}

// D -- NEGATIVE control: an exception region in the function, and a call
// after the last store -- the skip-ahead liveness walk is not allowed.
function guarded(a, f) {
  try {
    const arr = [{ k: a }, { k: a + 1 }];
    f(arr);
    return arr;
  } catch (e) {
    return [e];
  }
}

const desc = describe(function (n, list) { return n + ":" + list.map(function (d) { return d.key; }).join(","); }, function () { return 1; }, function () { return 2; });
print(JSON.stringify([desc, reload(1, 2, 3), liveTemp(4), guarded(5, function () {})]));
