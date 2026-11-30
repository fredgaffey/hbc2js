// Register reuse around for-of / for-in loops: a temp reused for the
// iterable after an unrelated earlier value, and a body temp distinct from
// the one before the loop. Each must split cleanly into its own variable.
function total(xs) {
  var n = xs.length;
  print("n " + n);
  var sum = 0;
  for (var x of xs) {
    var sq = x * x;
    sum = sum + sq;
  }
  return sum;
}
function keys(o) {
  var label = "keys of " + typeof o;
  print(label);
  var acc = [];
  for (var k in o) {
    var up = k.toUpperCase();
    acc.push(up);
  }
  return acc.join(",");
}
function both(o, xs) {
  var t = o.a;
  print("t " + t);
  var out = "";
  for (var k in o) out = out + k;
  for (var x of xs) out = out + x;
  return out;
}
function pick(o) {
  var head = o.name + "!";
  print(head);
  var n = 0;
  for (var item of o.list) {
    var w = item.w;
    n = n + w;
  }
  print("n " + n);
  var tag = o.tag + "?";
  print(tag);
  for (var key in o.map) {
    var v = o.map[key];
    print(key + "=" + v);
  }
  return n;
}
function nested(rows) {
  var r = rows.length * 2;
  print("r " + r);
  var s = "";
  for (var row of rows) {
    for (var cell of row) s = s + cell;
    s = s + "|";
  }
  var z = s.length;
  print("z " + z);
  return s;
}
var registry = {
  ping: [{ listener: function (a, b) { print("l1 " + this.id + a + b); }, context: { id: "x" } }, { listener: function (a) { print("l2 " + this.id + a); }, context: { id: "y" } }],
};
function emit(type) {
  var subs = registry[type];
  if (subs == null) return;
  var args = new Array(arguments.length > 1 ? arguments.length - 1 : 0);
  for (var i = 1; i < arguments.length; i++) args[i - 1] = arguments[i];
  var copy = Array.from(subs);
  for (var sub of copy) sub.listener.apply(sub.context, args);
}
emit("ping", 1, 2);
emit("none");
print(total([1, 2, 3]));
print(pick({ name: "a", list: [{ w: 2 }, { w: 5 }], tag: "t", map: { p: 1, q: 2 } }));
print(nested([[1, 2], [3]]));
print(keys({ a: 1, b: 2 }));
print(both({ a: 7, z: 1 }, ["p", "q"]));
