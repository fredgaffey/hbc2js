// Registers reused for short-lived values next to an early read of the same
// register (exprpre-1130, spec 02 section 12): a reused register's store folds
// into its single use, and the top-level call's arguments fold into the
// emitter's `Reflect.apply` argument list without reordering the earlier
// calls' effects.
var table = { a: [10, 20, 30], b: [1, 2, 3] };
function pick(key, i, j) {
  var before = key + "!";
  var row = table[key];
  var cell = row[i] + row[j];
  return before + cell;
}
function walk(obj, keys) {
  var out = [];
  for (var k = 0; k < keys.length; k++) {
    var v = obj[keys[k]];
    out.push(v === undefined ? "-" : v[0]);
  }
  return out.join("/");
}
print(pick("a", 0, 2), pick("b", 1, 1), walk(table, ["a", "x", "b"]));
