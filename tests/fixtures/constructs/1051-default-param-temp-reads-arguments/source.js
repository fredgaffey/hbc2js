// hunt6-1214: a parameter default that reads `arguments` (or `this`) and
// needs a temporary. The default-params rung moved such a default into a
// `function` IIFE, whose own `arguments` is empty and whose `this` differs.
function countArgs(a = arguments.length, b = arguments[0]) {
  return a + ',' + b;
}
function lastArg(a = arguments[arguments.length - 1] + '!' + arguments.length) {
  return a;
}
var obj = {
  tag: 'T',
  m: function (a = this.tag + arguments.length) {
    return a;
  },
};
print(countArgs(), countArgs(undefined, 9), countArgs(4));
print(lastArg(), lastArg(undefined, 'q'));
print(obj.m(), obj.m(undefined, 1));
