// 910: closure-naming v2 (ladder section 5.4, spec 38 section 5). Calls run
// before the slot's store (a module factory loading its dependencies), but
// no closure that reads the slot is created, passed, stored or called before
// it, so none of those calls can read the slot early. The slot takes the
// stored closure's name.
function factory(load, exports) {
  var dep;
  try { dep = load("dep"); } catch (e) { dep = null; }
  var tag = load("tag");
  var fmt = function format(v) { return tag + ":" + (dep ? dep(v) : v); };
  exports.both = function both(x) { return fmt(x) + "/" + fmt(x + 1); };
  return exports;
}
var mods = { dep: function (v) { return v * 2; }, tag: "T" };
print("factory:", factory(function (n) { return mods[n]; }, {}).both(3));
print("factory:", factory(function (n) { if (n === "dep") throw 1; return mods[n]; }, {}).both(3));

// The store follows a loop that calls out.
function looped(items, each) {
  var total = 0;
  for (var i = 0; i < items.length; i++) total += each(items[i]);
  var add = function adder(v) { return total + v; };
  return [1, 2].map(function (v) { return add(v); }).join();
}
print("looped:", looped([1, 2, 3], function (n) { return n * 10; }));
