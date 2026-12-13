// A function whose bytecode name is not a usable binding name: a property
// key that is not an IdentifierName ("a-b", "01", "5", "x y", a lone
// surrogate) or a reserved word (class, yield, let, await). Its `.name` is
// the key; the decompiled output must not print `_fnN` for it.
var o = {
  "a-b": function () { return 1; },
  "class": function () { return 2; },
  "01": function () { return 3; },
  5: function () { return 4; },
  "x y": function (a) { return a; },
  "\ud800": function () { return 5; },
  "if": () => 6
};
print(o["a-b"].name, o["a-b"](), o["class"].name, o["class"](), o["01"].name, o["01"]());
print(o[5].name, o[5](), o["x y"].name, o["x y"](7), o["\ud800"].name === "\ud800", o["\ud800"](), o["if"].name, o["if"]());
var f1 = function yield() { return typeof yield; };
print(f1.name, f1());
function let() { return "L"; }
print(let.name, let());
function await() { return "A"; }
print(await.name, await());
var d = Object.getOwnPropertyDescriptor(o["a-b"], "name");
print(d.writable, d.enumerable, d.configurable);
