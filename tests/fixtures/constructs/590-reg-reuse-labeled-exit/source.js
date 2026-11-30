// Register reuse across if/else joins that Hermes lowers to labeled-block
// exits: a temp written on both arms of a branch (one arm leaving early with
// `break L`) is a fresh live range, unrelated to the register's earlier value.
// The try/catch and loop cases must keep their values in one variable.
function pick(o) {
  var a = o.first;
  print("a " + a);
  var label;
  if (o.flag) {
    label = "yes:" + o.first;
  } else if (o.other) {
    label = "other:" + o.second;
  } else {
    label = "no";
  }
  print("label " + label);
  var n = o.second * 2;
  print("n " + n);
  return label.length + n;
}
function guarded(o) {
  var v = o.first;
  print("v " + v);
  try {
    v = o.second;
    if (v > 10) throw new Error("big");
    v = v + 1;
  } catch (e) {
    print("caught with " + v);
  }
  return v;
}
function carried(xs) {
  var acc = xs[0];
  print("acc0 " + acc);
  for (var i = 1; i < xs.length; i++) {
    if (xs[i] > 2) acc = acc + xs[i];
    else acc = acc - 1;
  }
  return acc;
}
print(pick({ first: 1, second: 2, flag: true }));
print(pick({ first: 3, second: 4, flag: false, other: true }));
print(pick({ first: 5, second: 6, flag: false, other: false }));
print(guarded({ first: 1, second: 4 }));
print(guarded({ first: 1, second: 40 }));
print(carried([1, 2, 3, 4]));
