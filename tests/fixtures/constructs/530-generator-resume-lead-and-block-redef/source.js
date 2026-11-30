// Generator resume shapes the yield family used to refuse (spec 25/29):
// a destructuring swap that reuses the forced-return register inside a
// block (R-Y9), a closure created ahead of the first yield, and a
// sloppy-mode `this` read ahead of the first yield (both entry leads).
function* fib() {
  let [a, b] = [0, 1];
  while (true) {
    yield a;
    [a, b] = [b, a + b];
  }
}
function* withHelper(n) {
  const twice = function (x) { return x * 2; };
  for (let i = 0; i < n; i++) yield twice(i);
}
function* sloppyThis(k) {
  const self = this;
  const v = yield k;
  return (self === globalThis) + ":" + v;
}
var f = fib(), seen = [];
for (var i = 0; i < 8; i++) seen.push(f.next().value);
print(seen.join(","), JSON.stringify(f.return(9)), JSON.stringify(f.next()));
print(JSON.stringify(fib().return(7)));
print([...withHelper(4)].join(","), JSON.stringify(withHelper(2).return(1)));
var s = sloppyThis(5);
print(JSON.stringify(s.next()), JSON.stringify(s.next("x")));
var t = sloppyThis(6);
print(JSON.stringify(t.return(3)), JSON.stringify(t.next()));
