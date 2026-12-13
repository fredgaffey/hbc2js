// A function whose `arguments` is materialised (ReifyArguments) at more than
// one point in the same frame: the later reify is a no-op in the VM, so a
// write made through the first object must still be visible afterwards.
function twice(flag) {
  if (flag) arguments[1] = 'written';
  var a = arguments;
  return String(a[1]) + '|' + String(arguments[1]) + '|' + (a === arguments);
}
print('twice, taken:', twice(true, 'given'));
print('twice, not taken:', twice(false, 'given'));

function viaAlias() {
  var _arguments = arguments;
  var inner = function () { return Array.prototype.join.call(_arguments, '-'); };
  var before = inner();
  if (arguments.length > 1) arguments[1] = 'changed';
  return before + ' / ' + inner() + ' / ' + typeof arguments;
}
print('alias:', viaAlias(1, 2, 3));
print('alias, one arg:', viaAlias(1));

function loopReify(n) {
  var seen = [];
  for (var i = 0; i < n; i++) {
    var a = arguments;
    a[i + 1] = 'w' + i;
    seen.push(a.length);
  }
  return seen.join(',') + '|' + Array.prototype.slice.call(arguments, 1).join(',');
}
print('loop:', loopReify(3, 'x', 'y', 'z'));
