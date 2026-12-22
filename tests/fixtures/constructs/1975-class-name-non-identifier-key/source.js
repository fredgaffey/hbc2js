// NamedEvaluation with a property key that is not an identifier: the class
// takes the key's string value as its `.name` ("a-b", "7", "x y"). class-recover
// cannot print it as `class a-b {}`; it must keep the name another way, not
// fall back to the nameless `(0, class {...})`.
var o = {
  "a-b": class { m() { return 1; } },
  7: class { constructor() { this.v = 7; } },
  "x y": class extends Array { m() { return 2; } },
  "1e3": class { static s() { return 3; } },
  "été": class { m() { return 4; } },
};
print(JSON.stringify(o["a-b"].name), JSON.stringify(o[7].name), JSON.stringify(o["x y"].name), JSON.stringify(o["1e3"].name), JSON.stringify(o["été"].name));
print(new o["a-b"]().m(), new o[7]().v, new o["x y"]().m(), o["1e3"].s(), new o["été"]().m());
var d = Object.getOwnPropertyDescriptor(o["a-b"], "name");
print(d.writable, d.enumerable, d.configurable);
function callPlain(F) { try { F(); return "called"; } catch (e) { return e instanceof TypeError ? "TypeError" : "other"; } }
print(callPlain(o["a-b"]), callPlain(o[7]));
// One function deep, and a static `name` method overriding the key's name.
function make() { var p = { "q-r": class { m() { return 5; } }, "s-t": class { static name() { return "own"; } } }; return p; }
(function () {
  var p = make();
  print(JSON.stringify(p["q-r"].name), new p["q-r"]().m(), typeof p["s-t"].name, p["s-t"].name());
})();
// Controls: no NamedEvaluation through a member assignment or a comma.
var m = {};
m["c-d"] = class { m() { return 6; } };
var c = (0, class { m() { return 7; } });
print(JSON.stringify(m["c-d"].name), JSON.stringify(c.name), new m["c-d"]().m(), new c().m());
