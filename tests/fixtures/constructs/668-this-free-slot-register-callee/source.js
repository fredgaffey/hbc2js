// hermesc loads the callee `fmt` out of its env slot into a register, then
// evaluates the argument (a `replace` call, which expression rebuilding cannot
// move the load across), then calls through the register with a junk
// receiver. The register's reaching write is the slot load and every store
// into the slot is a this-free closure, so the call must decompile as a plain
// call through the register, not `Reflect.apply(r, 0, [...])`.
(function () {
  "use strict";
  function outer(tag) {
    function fmt(s) {
      let out = "";
      for (let i = 0; i < s.length; i++) out += s[i] === " " ? "_" : s[i];
      return out.length > 40 ? fmt(out.slice(0, 40)) : tag + out;
    }
    return function inner(text, n) {
      let count = 0;
      for (let i = 0; i < n; i++) count += fmt(text.replace(/\n/g, " ")).length;
      return count + ":" + fmt(text.replace(/a/g, "b"));
    };
  }
  var f = outer("#");
  print(f("a b\nc", 3));
  print(f("aaaa\nbb\ncc", 0));
})();
