// 580: Babel's async lowering through @babel/runtime, in a Metro-shaped
// bundle (docs/specs/passes/26-babel-async-helper.md). Modules 0 and 1 are
// the verbatim bodies of @babel/runtime/helpers/interopRequireDefault.js and
// asyncToGenerator.js (7.29.7, MIT, Copyright (c) 2014-present Sebastian
// McKenzie and other contributors); module 2 is what
// @babel/plugin-transform-async-to-generator emits for two async functions.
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
function sum(_x) {
  return _sum.apply(this, arguments);
}
function _sum() {
  _sum = (0, _asyncToGenerator2.default)(function* (x) {
    var a = yield Promise.resolve(x + 1);
    var b = yield a * 2;
    return a + b;
  });
  return _sum.apply(this, arguments);
}
function guarded(_x2) {
  return _guarded.apply(this, arguments);
}
function _guarded() {
  _guarded = (0, _asyncToGenerator2.default)(function* (msg) {
    try {
      yield Promise.reject(new Error(msg));
      return "unreachable";
    } catch (e) {
      return "caught " + e.message;
    }
  });
  return _guarded.apply(this, arguments);
}
sum(1).then(function (v) { print("sum", v); });
guarded("boom").then(function (v) { print(v); });
print("sync end");
}, 2, [0, 1]);
__r(2);
