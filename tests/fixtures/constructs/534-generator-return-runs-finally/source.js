// Generators whose `.return()` at a suspend point must run an enclosing
// `finally` (or close an enclosing for-of iterator). Hermes <=96 duplicates
// that cleanup into the dispatcher's forced-return arm (spec 25 R-Y4, section 11).
var log = [];
function* fin(a) {
  try {
    var x = yield a;
    log.push("got " + x);
    yield a + 1;
  } finally {
    log.push("fin " + a);
  }
  return "end";
}
function* nested(a) {
  try {
    try {
      yield a;
    } finally {
      log.push("inner");
    }
    yield a * 2;
  } finally {
    log.push("outer");
  }
}
function* closes(list) {
  var total = 0;
  for (var v of list) {
    total += v;
    yield total;
  }
  return total;
}
function* throwsInFinally() {
  try {
    yield 1;
  } finally {
    throw new Error("from finally");
  }
}
var it = { i: 0, return: function () { log.push("closed"); return {}; }, next: function () { return { value: ++this.i, done: false }; }, [Symbol.iterator]: function () { return this; } };
var g = fin(1);
print(JSON.stringify(g.next()), JSON.stringify(g.return(7)), JSON.stringify(g.next()));
g = fin(2);
print(JSON.stringify(g.next()), JSON.stringify(g.next("v")), JSON.stringify(g.return(8)));
g = fin(3);
g.next();
try { g.throw(new Error("boom")); } catch (e) { print("caught " + e.message); }
g = fin(4);
print(JSON.stringify(g.next()), JSON.stringify(g.next()), JSON.stringify(g.next()));
g = nested(5);
print(JSON.stringify(g.next()), JSON.stringify(g.return(9)));
g = nested(6);
print(JSON.stringify(g.next()), JSON.stringify(g.next()), JSON.stringify(g.return(10)));
g = closes(it);
print(JSON.stringify(g.next()), JSON.stringify(g.next()), JSON.stringify(g.return(11)));
g = closes([1, 2]);
print(JSON.stringify([...g]));
g = throwsInFinally();
g.next();
try { g.return(1); } catch (e) { print("caught " + e.message); }
print(log.join(","));
