// hunt10-1214 / fixture 1090 narrow part: a member-assigned anonymous function
// must not get the member key as its .name (ES2024 13.15.2: no NamedEvaluation
// for a member target, so .name is ""). fn-naming R4b used to rename it
// `function key()`. Design: fixture1090-narrow.md section 4.
function install(target) {
  target.run = function () { return 1; };
}
var box = {};
install(box);
print(box.run() + ':' + (box.run.name === 'run'));
function Counter() {
  this.increment = function () { return 2; };
}
var c = new Counter();
print(c.increment() + ':' + (c.increment.name === 'increment'));
function factory(exports) {
  exports.useThing = function () { return 3; };
}
var m = {};
factory(m);
print(m.useThing() + ':' + (m.useThing.name === 'useThing'));
