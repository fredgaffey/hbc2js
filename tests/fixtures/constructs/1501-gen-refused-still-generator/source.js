// A generator whose state machine yield-recovery cannot rebuild (here: a
// labelled loop with yield in a switch discriminant, a yield* and a
// try/catch/finally) must still be a generator function: the call returns a
// real generator object (its prototype is G.prototype, it prints as
// [object Generator]), `new G()` throws, and the function's own prototype is
// %GeneratorFunction.prototype%. At v84-v96 the refused stub stayed a plain
// function returning a hand-made iterator object.
function* complex(a) {
  var r = [];
  lbl: for (var i = 0; i < a; i++) {
    try {
      switch (yield i) { case 1: continue lbl; case 2: break lbl; }
      r.push(yield* [i]);
    } catch (e) { r.push(yield e); } finally { r.push("f"); }
  }
  return r;
}
var g = complex(3);
print(Object.prototype.toString.call(g), g instanceof complex, Object.getPrototypeOf(g) === complex.prototype);
print(Object.getPrototypeOf(complex) === Object.getPrototypeOf(function* () {}), Object.getOwnPropertyNames(g).length, g[Symbol.iterator]() === g);
try { new complex(); print("constructible"); } catch (e) { print("new", e.constructor.name); }
complex.prototype.extra = function () { return "extra"; };
print(typeof g.extra === "function" ? g.extra() : "noextra");
print(JSON.stringify([g.next(), g.next(0), g.next(5), g.next(1), g.next(2), g.next()]));
var h = complex(2); h.next();
print(JSON.stringify(h.return(7)), JSON.stringify(h.next()));
var t = complex(2); t.next(); print(JSON.stringify(t.throw("E")), JSON.stringify(t.next(9)));
