// Sloppy-mode generators whose first segment reads `this` through the
// emitter's `this === null || this === undefined ? globalThis : Object(this)`
// coercion, which Hermes hoists ahead of the first resume prologue (spec 25
// section 9 / spec 29 R-YL4: a harmless entry lead).
var api = {
  flag: 2,
  request: function (p) { return "req:" + p + ":" + this.flag; },
  ask: function* (p) {
    print("deprecated");
    var r = yield this.request(p);
    return r === "ok";
  },
  guarded: function* (x) {
    if (this.flag) {
      var got = yield x;
      return got + this.flag;
    }
    return -1;
  }
};
var g = api.ask("cam");
print(JSON.stringify(g.next()), JSON.stringify(g.next("ok")));
print(JSON.stringify(api.ask("mic").return(4)));
var h = api.guarded(3);
print(JSON.stringify(h.next()), JSON.stringify(h.next(10)));
var bare = api.guarded;
var b = bare.call(null, 1);
print(JSON.stringify(b.next()));
print(JSON.stringify(api.guarded.call(5, 1).next()));
