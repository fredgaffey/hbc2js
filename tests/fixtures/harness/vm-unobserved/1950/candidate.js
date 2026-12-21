// hbc2js -- decompiled from v99.hbc
// HBC version 99, layout E, opcode table hbc99-mar2026
(function () {
  var __hbc_declareGlobal = (function (G, hasOwn, getOwnPropertyDescriptor, defineProperty) {
    return function __hbc_declareGlobal(name) {
      var d = getOwnPropertyDescriptor(G, name);
      if (d === undefined) defineProperty(G, name, { __proto__: null, value: undefined, writable: true, enumerable: true, configurable: false });
      else if (d.configurable) defineProperty(G, name, { __proto__: null, value: hasOwn(d, "value") ? d.value : undefined, writable: true, enumerable: true, configurable: false });
    };
  })(globalThis, Function.prototype.call.bind(Object.prototype.hasOwnProperty), Object.getOwnPropertyDescriptor, Object.defineProperty);
  function _fn0() {
    // fn#0 "global" (global)
    let _e0_0;
    var _fn1 = class {
  constructor() {
    // fn#1 "Foo"
    let prototype, create;
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    function _fn2() {
      // fn#2 "who"
      "use strict";
      return Foo;
    }
    var _fn6 = class {
  constructor() {
    // fn#6 "Outer"
    let prototype, create;
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    function _fn7() {
      // fn#7 "make"
      "use strict";
      let r1 = class Inner {
  constructor() {
    // fn#19 "Inner"
    "use strict";
  }
  get() {
    // fn#20 "get"
    "use strict";
    return Outer;
  }
};
      let prototype = r1.prototype;
      let prototype2 = r1.prototype;
      let get = Object.create(prototype2 === null ? null : typeof prototype2 === "object" || typeof prototype2 === "function" ? prototype2 : Object.prototype).get();
      return get;
    }
    var _fn8 = class {
  constructor() {
    // fn#8 "Stat"
    let prototype, create;
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    function _fn9() {
      // fn#9 "s"
      "use strict";
      return Stat;
    }
    var _fn10 = class {
  constructor() {
    // fn#10 "print"
    let prototype, create;
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    function _fn11() {
      // fn#11 "who"
      "use strict";
      let print2;
      print2 = print("host print reached");
      return 1;
    }
    var _fn12 = class {
  constructor() {
    // fn#12 "Math"
    let prototype, create;
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    function _fn13() {
      // fn#13 "m"
      "use strict";
      let max;
      max = Math.max(1, 2);
      return max;
    }
    var _fn14 = class {
  constructor() {
    // fn#14 "JSON"
    let prototype, create;
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    function _fn15() {
      // fn#15 "make"
      "use strict";
      let r1 = class I {
  constructor() {
    // fn#21 "I"
    "use strict";
  }
  g() {
    // fn#22 "g"
    "use strict";
    let r2 = JSON;
    let arr = [1];
    let stringify = r2.stringify(arr);
    return stringify;
  }
};
      let prototype = r1.prototype;
      let prototype2 = r1.prototype;
      let g = Object.create(prototype2 === null ? null : typeof prototype2 === "object" || typeof prototype2 === "function" ? prototype2 : Object.prototype).g();
      return g;
    }
    var _fn16 = class {
  constructor() {
    // fn#16 "Reflect"
    let prototype, create;
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    function _fn17() {
      // fn#17 "s"
      "use strict";
      let r2 = Reflect;
      let obj = {a: 1};
      let length = r2.ownKeys(obj).length;
      return length;
    }
    var _fn18 = class {
  constructor() {
    // fn#18 "print"
    let prototype, create, print2;
    prototype = new.target.prototype;
    print2 = print("ctor reached host print");
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
    return create;
  }
};
    __hbc_declareGlobal("Foo");
    __hbc_declareGlobal("K");
    __hbc_declareGlobal("Bar");
    __hbc_declareGlobal("KB");
    __hbc_declareGlobal("Outer");
    __hbc_declareGlobal("KO");
    __hbc_declareGlobal("Stat");
    __hbc_declareGlobal("KS");
    __hbc_declareGlobal("o1");
    __hbc_declareGlobal("Q");
    __hbc_declareGlobal("o2");
    __hbc_declareGlobal("o3");
    __hbc_declareGlobal("o4");
    let r0 = undefined;
    let r2 = _fn1;
    let prototype3 = r2.prototype;
    let r8 = "who";
    Object.defineProperty(prototype3, r8, {value: _fn2, writable: true, enumerable: false, configurable: true});
    let r1 = globalThis;
    r1.Foo = r2;
    r1.K = Foo;
    r1.Foo = "rebound";
    let r4_2 = print;
    let r2_2 = K;
    r4_2(new r2_2().who());
    _e0_0 = r0;
    let r2_3 = class Baz {
  constructor() {
    // fn#3 "Baz"
    "use strict";
  }
  who() {
    // fn#4 "who"
    "use strict";
    let r0;
    L0: {
      r0 = "?";
      if (typeof _e0_0 !== "function") {
        break L0;
      }
      r0 = "inner";
      break L0;
    }
    return r0;
  }
  peer() {
    // fn#5 "peer"
    "use strict";
    return Bar;
  }
};
    let prototype4 = r2_3.prototype;
    _e0_0 = r2_3;
    r1.Bar = r2_3;
    r1.KB = Bar;
    r1.Bar = "bar-rebound";
    let r4_3 = print;
    let r2_4 = KB;
    let who = new r2_4().who();
    let r2_5 = KB;
    r4_3(who, new r2_5().peer());
    let r2_6 = _fn6;
    let prototype5 = r2_6.prototype;
    let r7 = "make";
    Object.defineProperty(prototype5, r7, {value: _fn7, writable: true, enumerable: false, configurable: true});
    r1.Outer = r2_6;
    r1.KO = Outer;
    r1.Outer = "outer-rebound";
    let r3_2 = print;
    let r2_7 = KO;
    r3_2(new r2_7().make());
    let r2_8 = _fn8;
    let r5 = "s";
    Object.defineProperty(r2_8, r5, {value: _fn9, writable: true, enumerable: false, configurable: true});
    r1.Stat = r2_8;
    r1.KS = Stat;
    r1.Stat = "stat-rebound";
    print(KS.s());
    let obj2 = {print: null};
    let r3_3 = _fn10;
    let prototype6 = r3_3.prototype;
    Object.defineProperty(prototype6, r8, {value: _fn11, writable: true, enumerable: false, configurable: true});
    obj2.print = r3_3;
    r1.o1 = obj2;
    let r3_4 = print;
    let print3 = o1.print;
    r3_4(new print3().who());
    let r2_11 = _fn12;
    let prototype7 = r2_11.prototype;
    Object.defineProperty(prototype7, "m", {value: _fn13, writable: true, enumerable: false, configurable: true});
    r1.Q = r2_11;
    let r3_5 = print;
    let r2_12 = Q;
    r3_5(new r2_12().m());
    let obj3 = {JSON: null};
    let r3_6 = _fn14;
    let prototype8 = r3_6.prototype;
    Object.defineProperty(prototype8, r7, {value: _fn15, writable: true, enumerable: false, configurable: true});
    obj3.JSON = r3_6;
    r1.o2 = obj3;
    let r3_7 = print;
    let JSON2 = o2.JSON;
    r3_7(new JSON2().make());
    let obj4 = {Reflect: null};
    let r3_8 = _fn16;
    Object.defineProperty(r3_8, r5, {value: _fn17, writable: true, enumerable: false, configurable: true});
    obj4.Reflect = r3_8;
    r1.o3 = obj4;
    let r3_9 = print;
    let Reflect2 = o3.Reflect;
    r3_9(Reflect2.s());
    let obj5 = {print: null};
    let r3_10 = _fn18;
    obj5.print = r3_10;
    r1.o4 = obj5;
    let print4 = o4.print;
    let print42 = new print4();
    return print42;
  }
  return _fn0.call(globalThis);
})();
