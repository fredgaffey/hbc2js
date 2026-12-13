// fix-closure-identity-2 (refused names): a function whose bytecode name is
// declared again only inside some OTHER, nested scope -- a generator's or
// async function's inner body function, a sibling's local or parameter, a
// local inside a nested closure -- kept `.name` `_fnN` under `--passes on`,
// because `fn-naming` refused any name declared anywhere in the body.
function* counter(n) {
  for (var i = 0; i < n; i++) yield i;
}
async function fetchIt() {
  return 1;
}
function probe(read) {
  return read();
}
function hostReads() {
  var probe = 7;
  return probe + 1;
}
function viaLocal() {
  var out = [];
  out.push(probe(function () { return 3; }));
  out.push(probe(function () { return 4; }));
  return out.join();
}
async function awaiting(x) {
  var y = await x;
  return y + 1;
}
function key(k) {
  return 'k' + k;
}
function useKey(key) {
  return key + 1;
}
function host() {
  function walk() {
    return 'w';
  }
  function other() {
    var walk = 5;
    return walk;
  }
  return walk.name + ':' + walk() + ':' + other();
}
function helper() {
  return 1;
}
function outer() {
  var r = helper();
  function inner() {
    var helper = 2;
    return helper;
  }
  return r + inner();
}
function loopy() {
  var out = [];
  for (var i = 0; i < 2; i++) {
    out.push(function step() {
      return function () {
        var step = 3;
        return step;
      };
    });
  }
  return out[0].name + ':' + out[1]()() + ':' + (out[0] !== out[1]);
}
print('gen:', counter.name, Array.from(counter(3)).join());
print('async:', fetchIt.name);
print('local:', probe.name, hostReads(), probe(function () { return 2; }));
print('call-local:', probe.name, viaLocal(), awaiting.name);
print('param:', key.name, useKey(4), key(1));
print('nested:', host());
print('inner-local:', helper.name, outer());
print('expr:', loopy());
