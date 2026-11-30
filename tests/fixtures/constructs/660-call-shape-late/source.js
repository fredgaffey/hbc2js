// A plain call whose `this` register hermesc also uses for scratch
// elsewhere in the frame: before reg-split one register name spans every
// live range, so call-shape's R3h census (every write `undefined`) refuses
// and the call stays `Reflect.apply(f, rN, [...])`. After reg-split each
// live range has its own name and call-shape-late proves and folds it.
function drain(c, f, g) {
  while (c.n > 0) {
    c.n = c.n - 1;
    if (c.n % 2) f(c.n); else g(c.n, c);
  }
  return f(c);
}
print(drain({ n: 3 }, function (x) { print("f " + x); return x; }, function (x, c) { print("g " + x + " " + c.n); return c; }).n);
print(drain({ n: 0 }, function (x) { return typeof x; }, function () { return 1; }));
