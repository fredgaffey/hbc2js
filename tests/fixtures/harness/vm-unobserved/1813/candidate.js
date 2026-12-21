// hbc2js -- decompiled from v99.hbc
// HBC version 99, layout E, opcode table hbc99-mar2026
(function () {
  function _fn0() {
    // fn#0 "global" (global)
    function X() {
      // fn#1 "X"
      "use strict";
      let prototype, create;
      prototype = new.target.prototype;
      create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
      create.size = 3;
      return create;
    }
    if (!Object.prototype.hasOwnProperty.call(globalThis, "ns")) {
      globalThis.ns = undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(globalThis, "p")) {
      globalThis.p = undefined;
    }
    let r2 = globalThis;
    let obj = {X: X};
    r2.ns = obj;
    let r3_2 = class P {
  e = new (ns.X)();
  constructor() {
    // fn#2 "P"
    "use strict";
    this.now = 5;
  }
  total() {
    // fn#3 "total"
    "use strict";
    let r0 = this;
    let r0_2 = r0.e.size + r0.now;
    return r0_2;
  }
};
    let prototype2 = r3_2.prototype;
    let prototype3 = r3_2.prototype;
    let obj2 = {__proto__: prototype3, e: null};
    let X2 = ns.X;
    let x2 = new X2();
    obj2.e = x2;
    obj2.now = 5;
    r2.p = obj2;
    let r6_2 = print;
    let size = p.e.size;
    let now = p.now;
    let r8 = Object;
    let keys = r8.keys;
    let r3_5 = p;
    let join = Reflect.apply(keys, r8, [r3_5]).join();
    let r7_2 = p;
    let r2_2 = r6_2(size, now, join, r7_2.total());
    return r2_2;
  }
  return _fn0.call(globalThis);
})();
