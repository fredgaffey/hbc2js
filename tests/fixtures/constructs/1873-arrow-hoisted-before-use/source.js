// An arrow hoisted to the top of its host is read by a sibling function
// that is called later; arrows created in a loop capture per-iteration state.
function host(n) {
  function later() {
    return double(n) + 1;
  }
  const double = (x) => x * 2;
  return later();
}
print("host", host(4), host(0));

function makeAll() {
  var out = [];
  for (let i = 0; i < 3; i++) {
    out.push(() => i * 10);
  }
  return out.map((f) => f()).join(",");
}
print("loop", makeAll());

function pair() {
  const inc = (x) => x + 1;
  const twice = (x) => inc(inc(x));
  return twice(5);
}
print("pair", pair());

const top = (a) => helper(a) + 1;
function helper(a) {
  return a * 3;
}
print("top", top(2));
