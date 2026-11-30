// docs/specs/36-webpack-export.md, finding #37603: a webpack original has no
// `__d`, so `equiv --boot` recorded no factories on the original side. With
// `webpack: true` the prelude observes the runtime's
// `__webpack_modules__[id].call(module.exports, module, module.exports,
// __webpack_require__)` and reports enter/exit/throw under `module.id`.
// Metro runs never enable it (their traces must not change).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { findAllHermesVms } from "../../../src/harness/hermes-vm.ts";
import { bootTrace } from "../../../src/harness/boot-equiv.ts";
import { manifestIsWebpack, projectBootTrace } from "../../../src/harness/export-boot.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function vmOrSkip(t: TestContext): boolean {
  if (findAllHermesVms().length > 0) return true;
  t.skip("no Hermes VM");
  return false;
}

const RUNTIME = `(function () {
  var __webpack_modules__ = {
    10: function (module, exports, __webpack_require__) {
      var reg = __webpack_require__(11);
      reg.AppRegistry.registerComponent("WpApp", function () { return null; });
      exports.helper = function (f) { return f.call(null, 1, 2, 3); };
      exports.helper(function () {});
    },
    11: function (module) {
      module.exports = { AppRegistry: { registerComponent: function (k, f) { return k; } } };
    },
    12: function () { throw new Error("twelve"); },
  };
  var __webpack_module_cache__ = {};
  function __webpack_require__(moduleId) {
    var cached = __webpack_module_cache__[moduleId];
    if (cached !== undefined) return cached.exports;
    var module = __webpack_module_cache__[moduleId] = { id: moduleId, loaded: false, exports: {} };
    __webpack_modules__[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    module.loaded = true;
    return module.exports;
  }
  __webpack_require__.m = __webpack_modules__;
  __webpack_require__(10);
  try { __webpack_require__(12); } catch (e) {}
})();
`;

test("spec 36 #37603: the webpack probe reports each factory and the app key", (t) => {
  if (!vmOrSkip(t)) return;
  const r = bootTrace(RUNTIME, { seed: 0, webpack: true });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError));
  const p = projectBootTrace(r.trace);
  assert.deepEqual(p.filter((e) => /^(enter|exit|throw) /.test(e)), ["enter 10", "enter 11", "exit 11", "exit 10", "enter 12", "throw 12"]);
  assert.ok(p.some((e) => e.includes("WpApp")), p.join("\n"));
});

test("spec 36 #37603: without the flag (Metro runs) a webpack runtime records no factories", (t) => {
  if (!vmOrSkip(t)) return;
  const r = bootTrace(RUNTIME, { seed: 0 });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError));
  assert.deepEqual(projectBootTrace(r.trace).filter((e) => /^(enter|exit|throw) /.test(e)), []);
});

test("spec 36 #37603: equiv --boot enables the probe only for a webpack EXPORT.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-wp-probe-"));
  try {
    writeFileSync(join(dir, "EXPORT.json"), JSON.stringify({ source: { hbcVersion: 96, bundleKind: "webpack" } }));
    assert.equal(manifestIsWebpack(dir), true);
    writeFileSync(join(dir, "EXPORT.json"), JSON.stringify({ source: { hbcVersion: 96 } }));
    assert.equal(manifestIsWebpack(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #37610 (corpus a02): rspack's runtime never assigns `__webpack_require__.m`
// when nothing reads it, so the probe's `req.m[mod.id] === f` shape saw no
// factory at all. The call's own shape identifies it: `this` and the second
// argument are `module.exports` of a `{ id, loaded, exports }` module object.
test("spec 36 #37610: the webpack probe sees factories of a runtime without __webpack_require__.m", (t) => {
  if (!vmOrSkip(t)) return;
  const r = bootTrace(RUNTIME.replace("__webpack_require__.m = __webpack_modules__;", ""), { seed: 0, webpack: true });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError));
  assert.deepEqual(projectBootTrace(r.trace).filter((e) => /^(enter|exit|throw) /.test(e)), ["enter 10", "enter 11", "exit 11", "exit 10", "enter 12", "throw 12"]);
});
