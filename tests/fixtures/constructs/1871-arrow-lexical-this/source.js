// Arrows capture `this` lexically; a `function` nested inside an arrow
// keeps its own `this`. Strict and sloppy hosts.
var host = {
  k: 10,
  run: function () {
    return [1, 2].map((x) => this.k + x).join(",");
  },
  nested: function () {
    var outer = () => () => this.k * 2;
    return outer()();
  },
  inner: function () {
    var self = this;
    var a = () => {
      var fn = function () {
        return this === self ? "same" : typeof this;
      };
      return fn.call({ k: 1 }) + ":" + fn.call(self);
    };
    return a();
  },
};
print("run", host.run());
print("nested", host.nested());
print("inner", host.inner());

function Strict() {
  "use strict";
  this.v = 3;
  var get = () => this.v;
  this.get = get;
}
var s = new Strict();
print("strict", s.get(), s.get.call({ v: 99 }));

function sloppy() {
  var t = () => this;
  return t() === this;
}
print("sloppy", sloppy.call({}), sloppy.call(host));

var counter = {
  n: 0,
  inc: function () {
    [1, 2, 3].forEach(() => {
      this.n++;
    });
    return this.n;
  },
};
print("counter", counter.inc(), counter.inc());
