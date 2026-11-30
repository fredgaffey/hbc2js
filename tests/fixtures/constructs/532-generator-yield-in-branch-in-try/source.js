// A yield in an if/else arm below the generator's resume dispatcher, inside a
// try (spec 25 section 9, R-Y5 `cyclic-dispatch`): the resumed code runs
// inside that branch, after which control continues where the branch would
// have, not where the dispatcher's switch would.
function* inTry(c, log) {
  try {
    if (c) {
      var x = yield 1;
      log.push("got " + x);
    } else {
      log.push("skip");
    }
    log.push("after");
  } catch (e) {
    log.push("caught " + e);
  }
  return log.join(",");
}
function* earlyOut(c) {
  if (c) {
    var v = yield "asked";
    return "yes:" + v;
  }
  return "no";
}
function* both(c, log) {
  try {
    if (c) log.push(yield "a");
    else log.push(yield "b");
  } finally {
    log.push("fin");
  }
  return log.length;
}
function run(g, send) { var a = g.next(); var b = a.done ? a : g.next(send); return JSON.stringify([a, b]); }
print(run(inTry(true, []), "v"), run(inTry(false, []), "v"));
var t = inTry(true, []); t.next(); print(JSON.stringify(t.throw("E")));
print(JSON.stringify(inTry(true, []).return(3)));
print(run(earlyOut(true), 7), run(earlyOut(false), 7), JSON.stringify(earlyOut(1).return(2)));
var r = earlyOut(1); r.next(); print(JSON.stringify(r.return(5)), JSON.stringify(r.next()));
print(run(both(true, []), 1), run(both(false, []), 2));
