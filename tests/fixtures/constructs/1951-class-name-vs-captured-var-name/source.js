// Guards: a recovered class name must not capture an outer captured variable that var-naming/closure-naming
// would otherwise name identically (arr, i, obj, str, fn, len, res, ...), read inside the class's members.
function run() {
  var arr = [1, 2, 3];
  var i = 10;
  var obj = { k: "v" };
  var str = "s";
  var fn = function () { return "f"; };
  var len = 7;
  var res = [];
  var o = {
    arr: class { m() { return arr.length; } },
    i: class { m() { return i + 1; } static s() { return i; } },
    obj: class { m() { return obj.k; } },
    str: class { m() { return str + str; } },
    fn: class { m() { return fn(); } },
    len: class { constructor() { res.push(len); } },
    res: class { m() { return res.length; } },
  };
  for (i = 0; i < 2; i++) arr.push(i);
  var k = Object.keys(o);
  for (var j = 0; j < k.length; j++) {
    var C = o[k[j]];
    var inst = new C();
    print(k[j], typeof inst.m === "function" ? inst.m() : "-");
  }
  print(o.i.s(), arr.join(","));
}
run();
