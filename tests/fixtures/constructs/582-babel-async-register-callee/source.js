// 582: Babel async lowering whose helper reaches the call through a register,
// in a Metro-shaped bundle (docs/specs/passes/34-babel-async-helper.md). Modules 0 and 1 are
// the verbatim bodies of @babel/runtime/helpers/interopRequireDefault.js and
// asyncToGenerator.js (7.29.7, MIT, Copyright (c) 2014-present Sebastian
// McKenzie and other contributors); module 2 is what
// @babel/plugin-transform-async-to-generator emits, with the helper (or its module) first copied into a local.
var __mods = {};
function __d(factory, id, deps) { __mods[id] = { factory: factory, deps: deps, module: null }; }
function __r(id) {
  var m = __mods[id];
  if (m.module !== null) return m.module.exports;
  m.module = { exports: {} };
  m.factory(globalThis, __r, null, null, m.module, m.module.exports, m.deps);
  return m.module.exports;
}
__d(function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
function _interopRequireDefault(e) {
  return e && e.__esModule ? e : {
    "default": e
  };
}
module.exports = _interopRequireDefault, module.exports.__esModule = true, module.exports["default"] = module.exports;
}, 0, []);
__d(function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
function asyncGeneratorStep(n, t, e, r, o, a, c) {
  try {
    var i = n[a](c),
      u = i.value;
  } catch (n) {
    return void e(n);
  }
  i.done ? t(u) : Promise.resolve(u).then(r, o);
}
function _asyncToGenerator(n) {
  return function () {
    var t = this,
      e = arguments;
    return new Promise(function (r, o) {
      var a = n.apply(t, e);
      function _next(n) {
        asyncGeneratorStep(a, r, o, _next, _throw, "next", n);
      }
      function _throw(n) {
        asyncGeneratorStep(a, r, o, _next, _throw, "throw", n);
      }
      _next(void 0);
    });
  };
}
module.exports = _asyncToGenerator, module.exports.__esModule = true, module.exports["default"] = module.exports;
}, 1, []);
__d(function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
var _interopRequireDefault = _$$_REQUIRE(_dependencyMap[0]);
var _asyncToGenerator2 = _interopRequireDefault(_$$_REQUIRE(_dependencyMap[1]));
function viaDefault(k) {
  var h = _asyncToGenerator2.default;
  var one = h(function* (x) {
    var a = yield Promise.resolve(x + k);
    return a * 2;
  });
  var two = h(function* (x) {
    var b = yield x;
    return b + 1;
  });
  return [one, two];
}
function viaModule() {
  var m = _asyncToGenerator2;
  var three = (0, m.default)(function* (x) {
    var c = yield x;
    return c - 1;
  });
  var four = m.default(function* (x) {
    var d = yield x;
    return d * 10;
  });
  return [three, four];
}
function redefined(flag) {
  var h = _asyncToGenerator2.default;
  if (flag) h = function (g) { return function () { return typeof g; }; };
  var five = h(function* (x) {
    var e = yield x;
    return e + 100;
  });
  return five;
}
var pair = viaDefault(3);
pair[0](4).then(function (v) { print("one", v); });
pair[1](5).then(function (v) { print("two", v); });
var mods = viaModule();
mods[0](7).then(function (v) { print("three", v); });
mods[1](8).then(function (v) { print("four", v); });
redefined(false)(1).then(function (v) { print("five", v); });
print("swapped", redefined(true)(1));
print("sync end");
}, 2, [0, 1]);
__r(2);
