// gen-lowered (spec 37) negative twins: a hand-written iterator whose body has
// the lowered generator's exact protocol (status/index variables, the
// "executing generators" TypeError, action/value arguments, {value, done}
// results) must stay a plain function; and real generators whose locals are
// captured by closures created between yields (env-slot spill vs capture).
function makeIter() {
  let status = 0;
  let idx = 0;
  function body(action, value) {
    if (status === 2) {
      status = 3;
      throw new TypeError('Generator functions may not be called on executing generators');
    }
    if (status === 3) {
      if (action === 1) throw value;
      return { value: action === 2 ? value : undefined, done: true };
    }
    status = 2;
    try {
      if (idx === 0) {
        idx = 1;
        status = 1;
        return { value: 'a', done: false };
      }
      status = 3;
      return { value: 'end:' + value, done: true };
    } catch (e) {
      status = 3;
      throw e;
    }
  }
  return {
    next: function (v) { return body(0, v); },
    throw: function (e) { return body(1, e); },
    return: function (v) { return body(2, v); },
    [Symbol.iterator]() { return this; },
  };
}
const m = makeIter();
print(JSON.stringify(m.next()), JSON.stringify(m.next('z')), JSON.stringify(m.next()));
print(typeof makeIter.prototype, Object.getPrototypeOf(makeIter) === Function.prototype);

function* captures() {
  let n = 0;
  const inc = () => ++n;
  yield inc;
  inc();
  yield n;
  const later = () => n * 10;
  n = 7;
  yield later;
}
const c = captures();
const inc = c.next().value;
inc();
print(c.next().value);
const later = c.next().value;
print(later(), JSON.stringify(c.next()));

function* counterLoop(max) {
  let acc = '';
  for (let i = 0; i < max; i++) {
    const s = yield i;
    acc += s === undefined ? '.' : s;
  }
  return acc;
}
const cl = counterLoop(3);
print(JSON.stringify([cl.next(), cl.next('x'), cl.next(), cl.next('y'), cl.next()]));
