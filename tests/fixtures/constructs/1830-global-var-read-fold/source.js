// global-var-read: inside functions, hermesc reads a `var`-declared global
// with a plain GetById on the global object; the decompiler prints the bare
// name (a call, a `new` callee, a `typeof` operand), never `globalThis.x`.
var count = 0;
var log = [];
function note(t, v) { log.push(t); count++; return v; }
function Box(v) { this.v = v; }
function useAll(k) {
  var a = note("a", k);
  var b = new Box(a);
  var t = typeof note;
  log.push(typeof count);
  return [a, b.v, t, count].join();
}
print(useAll(4), log.join());
