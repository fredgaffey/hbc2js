// docs/specs/36-webpack-export.md acceptance tests. A single-bundle
// rspack-style main runtime (no `webpackChunk` global, no chunk loading),
// hand-written here and compiled by hermesc at test time: deps must see it
// as a webpack bundle, export must split it into one file per factory with
// the runtime's startup order, and the exported tree must run like the
// original under the Hermes VM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildInventory } from "../../../src/deps/inventory.ts";
import { exportProject } from "../../../src/export/index.ts";
import { splitProject } from "../../../src/split/index.ts";
import { findHermesc, runHermesc } from "../../support/hermesc.ts";
import { findHermesVm } from "../../support/hermesvm.ts";

const RUNTIME = `(function () {
  var __webpack_modules__ = {
    10: function (module, exports, __webpack_require__) {
      "use strict";
      __webpack_require__.r(exports);
      var lib = __webpack_require__(11);
      var def = __webpack_require__.n(__webpack_require__(12));
      print("ten:" + lib.greet("wp") + ":" + def()() + ":" + __webpack_require__.o(lib, "greet") + ":" + (exports.__esModule === true) + ":" + module.id);
    },
    11: function (module, exports, __webpack_require__) {
      "use strict";
      __webpack_require__.r(exports);
      __webpack_require__.d(exports, { greet: function () { return greet; } });
      function greet(x) { return "hi " + x; }
      print("eleven:" + Object.keys(exports).join(","));
    },
    12: function (module) { module.exports = function () { return "cjs-twelve"; }; print("twelve"); },
    13: function (module, exports, __webpack_require__) { print("thirteen:" + (__webpack_require__.g === globalThis) + ":" + (this === exports)); },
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
  __webpack_require__.g = (function () { return globalThis; })();
  __webpack_require__.o = function (obj, prop) { return Object.prototype.hasOwnProperty.call(obj, prop); };
  __webpack_require__.d = function (exports, definition) {
    for (var key in definition) if (__webpack_require__.o(definition, key) && !__webpack_require__.o(exports, key)) Object.defineProperty(exports, key, { enumerable: true, get: definition[key] });
  };
  __webpack_require__.r = function (exports) {
    if (typeof Symbol !== "undefined" && Symbol.toStringTag) Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    Object.defineProperty(exports, "__esModule", { value: true });
  };
  __webpack_require__.n = function (module) {
    var getter = module && module.__esModule ? function () { return module["default"]; } : function () { return module; };
    __webpack_require__.d(getter, { a: getter });
    return getter;
  };
  __webpack_require__(13);
  __webpack_require__(10);
})();
`;

// #37607: rspack inlines the entry module's body into the runtime as a
// closure reaching __webpack_require__ through the IIFE's environment
// (\`arguments\` keeps hermesc -O from inlining it into the IIFE).
const RUNTIME_INLINE_ENTRY = RUNTIME.replace("  __webpack_require__(10);\n", `  var __webpack_exports__ = {};
  (function () {
    "use strict";
    print("entry-start:" + arguments.length);
    __webpack_require__.r(__webpack_exports__);
    var ten = __webpack_require__(10);
    print("entry:" + (__webpack_exports__.__esModule === true) + ":" + typeof ten);
  })();
`);

const VERSION = 96 as const;

function compile(dir: string, source: string = RUNTIME): string {
  const hermesc = findHermesc(VERSION)!;
  writeFileSync(join(dir, "wp.js"), source, "utf8");
  const out = join(dir, "wp.hbc");
  const r = runHermesc(hermesc, ["-O", "-emit-binary", `-out=${out}`, "wp.js"], dir);
  assert.equal(r.status, 0, r.stderr);
  return out;
}

function withDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-wp-export-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** CommonJS linker over the export file map, booting through `index.js`. */
function linkTree(files: ReadonlyMap<string, string>): string {
  const parts: string[] = ["var __files = {};"];
  for (const [path, text] of files) {
    if (!path.endsWith(".js") || !(path.startsWith("src/") || path === "index.js")) continue;
    parts.push(`__files[${JSON.stringify(path)}] = function (require, module, exports) {\n${text}\n};`);
  }
  parts.push(`
var __cache = {};
function __resolve(from, rel) {
  var out = from.split("/"); out.pop();
  rel.split("/").forEach(function (seg) { if (seg === "..") out.pop(); else if (seg !== ".") out.push(seg); });
  return out.join("/");
}
function __load(path) {
  if (__cache[path]) return __cache[path].exports;
  var fn = __files[path];
  if (fn === undefined) throw new Error("no file " + path);
  var mod = { exports: {} };
  __cache[path] = mod;
  fn(function (rel) { return __load(__resolve(path, rel)); }, mod, mod.exports);
  return mod.exports;
}
__load("index.js");
`);
  return parts.join("\n");
}

const skipReason = findHermesc(VERSION) === null ? "no hermesc v96 (tools/hermesc)" : null;

test("spec 36: a webpack runtime without a webpackChunk global is a webpack bundle", { skip: skipReason ?? false }, () =>
  withDir((dir) => {
    const inv = buildInventory(new Uint8Array(readFileSync(compile(dir)))).inventory;
    assert.equal(inv.bundleKind, "webpack");
    assert.deepEqual(inv.modules.map((m) => m.localModuleId).sort((a, b) => a! - b!), [10, 11, 12, 13]);
  }));

test("spec 36: split gives one file per webpack factory and the runtime's startup order", { skip: skipReason ?? false }, () =>
  withDir((dir) => {
    const r = splitProject(new Uint8Array(readFileSync(compile(dir))));
    assert.equal(r.bundleKind, "webpack");
    assert.deepEqual(r.modules.map((m) => m.id), [10, 11, 12, 13]);
    assert.deepEqual(r.startupModuleIds, [13, 10]);
    assert.equal(r.entryModuleId, 10);
    assert.deepEqual(r.modules.find((m) => m.id === 10)!.deps, [11, 12]);
  }));

test("spec 36: the exported webpack tree runs like the original under the Hermes VM", { skip: skipReason ?? false }, async (t) => {
  const vm = findHermesVm(VERSION);
  if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
  await withDir(async (dir) => {
    const hbc = compile(dir);
    const expected = execFileSync(vm.path, [join(dir, "wp.js")], { encoding: "utf8" });
    assert.match(expected, /^thirteen:true:true\neleven:greet\ntwelve\nten:hi wp:cjs-twelve:true:true:10\n$/);
    for (const tier of ["flat", "passes"] as const) {
      const r = await exportProject(hbc, { substitute: "none", workers: 1, tier });
      assert.ok(!(r.manifest.unresolved as { kind: string }[]).some((u) => u.kind === "no-metro-modules"), tier);
      // #37603: equiv --boot reads this to probe the original's webpack factories.
      assert.equal((r.manifest.source as { bundleKind?: string }).bundleKind, "webpack", tier);
      const js = join(dir, `run-${tier}.js`);
      writeFileSync(js, linkTree(r.files));
      assert.equal(execFileSync(vm.path, [js], { encoding: "utf8" }), expected, `tier ${tier}`);
    }
  });
});

test("#37607: an inlined entry closure is exported as its own entry and runs last, like the original", { skip: skipReason ?? false }, async (t) => {
  const vm = findHermesVm(VERSION);
  if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
  await withDir(async (dir) => {
    const hbc = compile(dir, RUNTIME_INLINE_ENTRY);
    const s = splitProject(new Uint8Array(readFileSync(hbc)));
    assert.deepEqual(s.entryClosure?.ids, [10]);
    assert.deepEqual(s.startupModuleIds, [13]);
    const expected = execFileSync(vm.path, [join(dir, "wp.js")], { encoding: "utf8" });
    assert.match(expected, /^thirteen:true:true\nentry-start:0\neleven:greet\ntwelve\nten:hi wp:cjs-twelve:true:true:10\nentry:true:object\n$/);
    for (const tier of ["flat", "passes"] as const) {
      const r = await exportProject(hbc, { substitute: "none", workers: 1, tier });
      const js = join(dir, `run-${tier}.js`);
      writeFileSync(js, linkTree(r.files));
      assert.equal(execFileSync(vm.path, [js], { encoding: "utf8" }), expected, `tier ${tier}`);
    }
  });
});


// #37733: a factory that keeps `__webpack_require__` in a closure and calls
// it later (rspack's guarded startup helpers do) has no deps the split can
// see, so the module it requires was in no file's require list: Metro left
// it out and the registry threw `module 15 is not registered`. A webpack
// export registers every factory up front.
const RUNTIME_HIDDEN_DEP = RUNTIME.replace("    12: function (module)", `    14: function (module, exports, __webpack_require__) {
      var req = __webpack_require__;
      module.exports = function later() { return req(arguments.length + 15); };
    },
    15: function (module) { module.exports = "fifteen"; print("fifteen"); },
    12: function (module)`).replace('      print("ten:"', '      print(__webpack_require__(14)());\n      print("ten:"');

test("#37733: a module only reached through a stashed require is still registered in the export", { skip: skipReason ?? false }, async (t) => {
  const vm = findHermesVm(VERSION);
  if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
  await withDir(async (dir) => {
    const hbc = compile(dir, RUNTIME_HIDDEN_DEP);
    const expected = execFileSync(vm.path, [join(dir, "wp.js")], { encoding: "utf8" });
    assert.match(expected, /\nfifteen\nfifteen\nten:/);
    for (const tier of ["flat", "passes"] as const) {
      const r = await exportProject(hbc, { substitute: "none", workers: 1, tier });
      // Only what `index.js` reaches through static requires is in the app.
      const reached = new Set<string>();
      const walk = (path: string): void => {
        if (reached.has(path)) return;
        reached.add(path);
        for (const m of (r.files.get(path) ?? "").matchAll(/require\("(\.[^"]+)"\)/g)) {
          const out = path.split("/").slice(0, -1);
          for (const seg of m[1]!.split("/")) if (seg === "..") out.pop(); else if (seg !== ".") out.push(seg);
          walk(out.join("/"));
        }
      };
      walk("index.js");
      const files = new Map([...r.files].filter(([p]) => reached.has(p) || !p.startsWith("src/")));
      const js = join(dir, `run-${tier}.js`);
      writeFileSync(js, linkTree(files));
      assert.equal(execFileSync(vm.path, [js], { encoding: "utf8" }), expected, `tier ${tier}`);
    }
  });
});
