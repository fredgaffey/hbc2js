// gen2-1214 (random class/closure generator, seeds 16/23/30/41 cls): v98/v99
// define a class `get x(){}` / `set x(v){}` pair as two
// DefineOwnGetterSetterByVal instructions, each with the other half an
// `undefined` register. When that register is loaded once at the top and
// reused for something else later in the function, it is not "written only
// by LoadConstUndefined", so the emitter passed the register as a real
// `get`/`set` and the setter's definition wiped the getter (reading the
// accessor then saw no getter: `nog` instead of the value).
"use strict";
function make(list, seed) {
  var r = [];
  var fs = [];
  for (const i of [0, 1, 2]) { let j = i * 2 + 2; fs.push(() => typeof j + typeof i); }
  r.push(fs.map(F => F()).join());
  class U {
    get a0() { return "ga" + this.x0; }
    set a0(v) { this.x0 = v; }
    static #q = seed;
    static gq() { return U.#q; }
  }
  var u = new U();
  r.push(Object.getOwnPropertyNames(U.prototype).map(k => {
    var d = Object.getOwnPropertyDescriptor(U.prototype, k);
    if (k === "constructor") return k;
    return d.get ? k + "=" + u[k] : k + ":nog";
  }).join(), U.gq());
  return r.join(",");
}
(typeof print === "function" ? print : console.log)(make([1, 2], undefined) + ";" + make([3], 4));
