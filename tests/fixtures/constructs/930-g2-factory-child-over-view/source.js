// docs/BUGS.md row "closures a G2 factory creates over its own captured
// environment are hosted outside the factory" (bug sweep 2, react-navigation
// hbc98 fn#11751, children fn#14082-14086). docs/BUGS-TRIAGE-1213.md item 1.
// Fixture 440's shape (hermesc v98+ inlines `wrap` into its own methods, so
// every method is created from several contexts, one of them itself, and
// becomes a G2 factory `_mk<f>(_c<f>)`), plus a closure each method creates
// over the environment it CAPTURED (GetParentEnvironment 0 = the factory's
// view), not one it allocates: `peek` reads `value`/`count` of the wrap
// instance the method belongs to. If `peek` is declared at the first copy's
// host instead of inside the factory, the factory body cannot see it
// (STUB:E_UNBOUND_IDENT) or binds the wrong instance.
(function () {
  "use strict";
  var log = [];
  var seq = 0;
  function wrap(value, tag) {
    var count = 0;
    var id = ++seq;
    return {
      map: function (fn) {
        count++;
        var peek = function () { return tag + value + "/" + count; };
        log.push(peek());
        return wrap(fn(value), tag + "m");
      },
      both: function (fn) {
        count++;
        var look = function (k) { return value * k + count; };
        return wrap(fn(look(2)), tag + "b");
      },
      get: function () { return tag + ":" + value + ":" + count + "#" + id; },
    };
  }
  var w = wrap(1, "s");
  var w2 = w.map(function (x) { return x + 1; }).both(function (x) { return x * 3; });
  var w3 = w2.map(function (x) { return x - 1; });
  w2.both(function (x) { return x; });
  var w4 = w3.map(function (x) { return x * 10; }).map(function (x) { return x + 7; });
  log.push(w.get(), w2.get(), w3.get(), w4.get());
  log.push(String(w.map === w2.map), w4.map.name + "/" + w4.both.name, "seq=" + seq);
  print(log.join(" "));
})();
