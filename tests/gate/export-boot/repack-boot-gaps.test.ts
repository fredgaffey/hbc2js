// docs/specs/36-webpack-export.md, Open: three stub-host gaps a Re.Pack
// original hid behind guardedWebpackRequire (which reports a factory's throw
// through ErrorUtils.reportFatalError and returns undefined):
// #37611 a VM without Unicode property escapes rejects `\p{Pat_Syn}`;
// #37612 a bridge module's JSI `install()` defined no global binding;
// #37613 a fatal reported during boot was silent.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { findAllHermesVms, findHermesVm } from "../../../src/harness/hermes-vm.ts";
import { bootTrace, unicodePropertyTables } from "../../../src/harness/boot-equiv.ts";
import { bundleEvidence, installGlobalEvidence } from "../../../src/harness/native-manifest.ts";
import type { NativeManifest } from "../../../src/harness/native-manifest.ts";

function vmOrSkip(t: TestContext): boolean {
  if (findAllHermesVms().length === 0) {
    t.skip("no Hermes VM");
    return false;
  }
  return true;
}

test("#37611: a VM without Unicode property escapes gets a RegExp stand-in for the properties the bundle names", (t) => {
  const vm = findHermesVm(96);
  if (vm === null) { t.skip("no v96 VM"); return; }
  const src = `
    var re = RegExp("[^\\\\p{Pat_Syn}\\\\p{Pat_WS}]+", "u");
    var m = re.exec("{ foo_1 }");
    if (m === null || m[0] !== "foo_1") throw new Error("exec " + JSON.stringify(m));
    if (!new RegExp("^\\\\P{Pat_WS}$", "u").test("a") || new RegExp("^\\\\P{Pat_WS}$", "u").test(" ")) throw new Error("\\\\P outside a class");
    if (!(/x/ instanceof RegExp) || /x/.constructor !== RegExp || "a,b".split(/,/).length !== 2) throw new Error("RegExp identity");
    if (RegExp("a", "g").flags !== "g" || !(new RegExp("b") instanceof RegExp)) throw new Error("plain patterns");
    var threw = false;
    try { RegExp("[", "u"); } catch (e) { threw = e instanceof SyntaxError; }
    if (!threw) throw new Error("an invalid pattern must still throw");
  `;
  const r = bootTrace(src, { seed: 0, vm: vm.path });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

test("#37611: property tables are Node's own Unicode data, BMP ranges merged", () => {
  const t = unicodePropertyTables('RegExp("[^\\\\p{Pat_Syn}\\\\p{Pat_WS}]", "u"); /\\p{Bogus}/u');
  assert.deepEqual(Object.keys(t), ["Pat_Syn", "Pat_WS"]);
  assert.deepEqual(t.Pat_WS, [[0x09, 0x0d], [0x20, 0x20], [0x85, 0x85], [0x200e, 0x200f], [0x2028, 0x2029]]);
  assert.deepEqual(t.Pat_Syn![0], [0x21, 0x2f]);
});

test("#37612: names read off a global alias near a bridge install() are install-global evidence", () => {
  const src = `
    function isLoaded() { let r1 = _e1_2["default"]; return typeof r1.getStringMMKV === "function"; }
    var installed = _e1_2.bridge.install();
    let r4 = r1.g; r4.setStringMMKV(a1, a2); r4.location; r4.assigned = 1;
  ` + " ".repeat(4000) + "let r9 = r1.g; r9.IS_FAR_AWAY;";
  assert.deepEqual(installGlobalEvidence(src), ["getStringMMKV", "setStringMMKV"]);
  assert.deepEqual(installGlobalEvidence(src.replace(".install()", ".init()")), []);
});

test("#37612: the stub host's install() returns true and defines the install globals", (t) => {
  if (!vmOrSkip(t)) return;
  const natives = { schema: "boot-native/1", present: { MMKVStorage: {} }, installGlobals: ["getStringMMKV"] } as unknown as NativeManifest;
  const src = `
    if (typeof global.getStringMMKV === "function") throw new Error("defined before install()");
    if (globalThis.nativeModuleProxy.MMKVStorage.install() !== true) throw new Error("install() must return true");
    if (typeof global.getStringMMKV !== "function") throw new Error("MMKVStorage bindings not installed");
    global.getStringMMKV("k", "id");
  `;
  const r = bootTrace(src, { seed: 0, natives });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

test("#37617: an install global reads like a fresh install's empty store (undefined, not a host stub)", (t) => {
  if (!vmOrSkip(t)) return;
  const natives = { schema: "boot-native/1", present: { MMKVStorage: {} }, installGlobals: ["getStringMMKV", "setStringMMKV"] } as unknown as NativeManifest;
  const src = `
    globalThis.nativeModuleProxy.MMKVStorage.install();
    var v = global.getStringMMKV("k", "id");
    if (v) JSON.parse(v);
    if (v !== undefined) throw new Error("getter returned " + typeof v);
    if (global.setStringMMKV("k", "v", "id") !== undefined) throw new Error("setter returned a value");
  `;
  const r = bootTrace(src, { seed: 0, natives });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
});

test("#37613: a fatal reported through ErrorUtils during boot ends the boot as the original's throw", (t) => {
  if (!vmOrSkip(t)) return;
  const src = `
    var handler = function () { /* swallowed, as a loader's catch would */ };
    globalThis.ErrorUtils = { reportFatalError: function (e) { handler(e, true); }, setGlobalHandler: function (h) { handler = h; } };
    function guardedRequire(f) { try { return f(); } catch (e) { ErrorUtils.reportFatalError(e); return undefined; } }
    guardedRequire(function () { throw new TypeError("factory boom"); });
  `;
  const r = bootTrace(src, { seed: 0 });
  assert.equal(r.reachedEnd, false);
  assert.equal(r.bootError?.message, "factory boom");
});

test("#37620: an unguarded NativeModules bind in a webpack factory (no __d trailer) is required", () => {
  // Readable decompile of a Re.Pack factory: registers are reused, so a
  // guard on the same register name far away in the bundle is not this bind's.
  const factory = `
          r6 = r3.NativeModules.RNKeychainManager;
          _e6640_1 = r6;
          _e6640_2 = Object.freeze((r3 = {ANY: r6.SECURITY_LEVEL_ANY}, r6 = r6.SECURITY_LEVEL_SECURE_HARDWARE, r3.SECURE_HARDWARE = r6, r3));
          r6 = foo();
  `;
  const elsewhere = " ".repeat(5000) + "if (r6) { r6.x(); }";
  assert.ok(bundleEvidence(factory + elsewhere).required.has("RNKeychainManager"));
  // Guarded within the factory: still not required.
  assert.ok(!bundleEvidence(factory.replace("_e6640_1 = r6;", "if (r6) { _e6640_1 = r6; }") + elsewhere).required.has("RNKeychainManager"));
});

test("#37621: a NativeModules bind that throws when loosely equal to null is required", () => {
  const readable = `
            r8 = r4.NativeModules.QuickSQLite;
            if (r8 == r7) {
              r2 = Error;
              r0 = r2.prototype;
              r12 = "Base quick-sqlite module not found. Maybe try rebuilding the app.";
              throw r12;
            }
  `;
  assert.ok(bundleEvidence(readable).required.has("QuickSQLite"));
  assert.ok(bundleEvidence("__d(function(g,r,i,a,m,e,d){var n=r(d[0]).NativeModules.QSq;if(null==n)throw new Error('x');n.install()},1,[]);").required.has("QSq"));
  // A null check that falls back instead of throwing stays optional.
  assert.ok(!bundleEvidence(readable.replace("throw r12;", "r12 = 1;")).required.has("QuickSQLite"));
});

test("#37622: a global read straight off the webpack global alias near install() is install-global evidence", () => {
  const src = `
            r4 = r8.install();
            if (r4 !== r6) { throw r1; }
            r6 = r5.g.__QuickSQLiteProxy;
            if (r6 == r7) { throw r1; }
            r9 = r5.g.Promise;
  `;
  assert.deepEqual(installGlobalEvidence(src), ["__QuickSQLiteProxy"]);
});

test("#37626: an AppRegistry exported as a webpack ES-module live binding still has registerComponent observed", (t) => {
  if (!vmOrSkip(t)) return;
  const src = `(function () {
    var mods = {
      1: function (module, exports, req) {
        Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
        Object.defineProperty(exports, "__esModule", { value: true });
        // RN 0.82's AppRegistry built by SWC: a namespace whose own
        // members are live-binding getters too.
        var reg = function (k, f) { return k; };
        var AppRegistry = {};
        Object.defineProperty(AppRegistry, "registerComponent", { enumerable: true, configurable: true, get: function () { return reg; } });
        Object.defineProperty(exports, "AppRegistry", { enumerable: true, get: function () { return AppRegistry; } });
      },
      2: function (module, exports, req) { req(1).AppRegistry.registerComponent("App", function () { return null; }); },
    };
    var cache = {};
    function req(id) {
      if (cache[id] !== undefined) return cache[id].exports;
      var module = cache[id] = { id: id, loaded: false, exports: {} };
      mods[id].call(module.exports, module, module.exports, req);
      module.loaded = true;
      return module.exports;
    }
    req(2);
  })();`;
  const r = bootTrace(src, { seed: 0, wrapFactories: true, webpack: true });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
  assert.deepEqual(r.trace.records.flatMap((x) => (x.k === "call" && x.fn === "registerComponent" ? [x.args] : [])), [['"App"']]);
});

test("#37718: an AppRegistry of non-configurable live-binding getters, reached through react-native's lazy index getter, has registerComponent observed", (t) => {
  if (!vmOrSkip(t)) return;
  // The Re.Pack corpus app (RN 0.82, SWC): AppRegistryImpl exports each
  // member as `{ enumerable: true, get }` (non-configurable, so it cannot be
  // redefined); AppRegistry.js re-exports that namespace the same way; and
  // react-native's index reads it through a configurable lazy getter. The
  // original reached the end of boot with no app key recorded.
  const src = `(function () {
    var mods = {
      10: function (module, exports, req) {
        Object.defineProperty(exports, "__esModule", { value: true });
        var reg = function (k, f) { return k; };
        var run = function (k) {};
        Object.defineProperty(exports, "registerComponent", { enumerable: true, get: function () { return reg; } });
        Object.defineProperty(exports, "runApplication", { enumerable: true, get: function () { return run; } });
        Object.defineProperty(exports, "getAppKeys", { enumerable: true, get: function () { return function () { return []; }; } });
      },
      11: function (module, exports, req) {
        Object.defineProperty(exports, "__esModule", { value: true });
        var ns = req(10);
        Object.defineProperty(exports, "AppRegistry", { enumerable: true, get: function () { return ns; } });
        ns.registerComponent("LogBox", function () { return null; });
        globalThis.RN$AppRegistry = ns;
      },
      12: function (module, exports, req) {
        module.exports = {
          get AppRegistry() { return req(11).AppRegistry; },
          get Other() { throw new Error("lazy getter read at module exit"); },
        };
      },
      2: function (module, exports, req) {
        var rn = req(12);
        var a = rn.AppRegistry;
        if (a !== rn.AppRegistry) throw new Error("AppRegistry identity changed between reads");
        if (Object.keys(a).join() !== "registerComponent,runApplication,getAppKeys") throw new Error("keys " + Object.keys(a).join());
        a.registerComponent("App", function () { return null; });
        rn.AppRegistry.registerComponent("Share", function () { return null; });
      },
    };
    var cache = {};
    function req(id) {
      if (cache[id] !== undefined) return cache[id].exports;
      var module = cache[id] = { id: id, loaded: false, exports: {} };
      mods[id].call(module.exports, module, module.exports, req);
      module.loaded = true;
      return module.exports;
    }
    req(2);
  })();`;
  const r = bootTrace(src, { seed: 0, wrapFactories: true, webpack: true });
  assert.equal(r.reachedEnd, true, JSON.stringify(r.bootError ?? r.why));
  // LogBox registers inside AppRegistry.js itself, past any re-export hook:
  // the same on both sides (a Metro export registers it there too).
  assert.deepEqual(r.trace.records.flatMap((x) => (x.k === "call" && x.fn === "registerComponent" ? [x.args] : [])), [['"App"'], ['"Share"']]);
});
