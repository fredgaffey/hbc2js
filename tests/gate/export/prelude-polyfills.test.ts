// docs/specs/29-export.md §4.7, finding cluster
// boot-divergent-missing-factories-a11 (corpus app a11, Expo, HBC 96: boot
// DIVERGENT 1222 vs 1220 factories). The bundle ran Expo's prelude polyfills
// (a web-streams polyfill defining globalThis.ReadableStream) before any
// `__d`; the export's metro.config.js only had RN's defaults, so the global
// was missing and a module took another branch.
//
// A small Metro-shaped bundle: a require polyfill, an error-guard polyfill
// (both bundler defaults) and one extra polyfill that defines a global, then
// one module reading `typeof` that global. The export must carry the extra
// one (and only it) as a decompiled file, wire it into metro.config.js, and a
// boot of the tree in that order must see the global.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { requireHermesc, runHermesc } from "../../support/hermesc.ts";
import { findHermesVm } from "../../support/hermesvm.ts";
import { exportProject } from "../../../src/export/index.ts";
import { buildMetroConfigJs } from "../../../src/export/boilerplate.ts";

const BUNDLE = `
var __BUNDLE_START_TIME__ = 0;
(function (global) {
  var modules = Object.create(null);
  function define(factory, id, deps) { modules[id] = { factory: factory, deps: deps, mod: null }; }
  function metroRequire(id) {
    var m = modules[id];
    if (m.mod) return m.mod.exports;
    m.mod = { exports: {} };
    m.factory(global, metroRequire, null, null, m.mod, m.mod.exports, m.deps);
    return m.mod.exports;
  }
  global.__r = metroRequire;
  global.__d = define;
  global.__c = function () { modules = Object.create(null); };
})(globalThis);
(function (global) {
  global.ErrorUtils = { setGlobalHandler: function () {}, reportFatalError: function (e) { throw e; } };
})(globalThis);
(function (global) {
  function ExtraStream(src) { this.src = src; }
  ExtraStream.prototype.read = function () { return "chunk:" + this.src; };
  global.ExtraStream = ExtraStream;
})(globalThis);
__d(function (global, require, importDefault, importAll, module, exports, dependencyMap) {
  module.exports = typeof ExtraStream === "function" ? new ExtraStream("a").read() : "no-stream";
}, 0, []);
__r(0);
`;

/** Runs the export the way Metro orders it: every prelude polyfill file wrapped
 *  in Metro's polyfill wrapper, then the registry and module files (a tiny
 *  CommonJS linker over the file map), then module 0. */
function bootScript(files: ReadonlyMap<string, string>, polyfills: readonly string[]): string {
  const parts: string[] = [];
  for (const p of polyfills) parts.push(`(function (global) {\n${files.get(p)!}\n})(globalThis);`);
  parts.push("var __files = {};");
  for (const [path, text] of files) {
    if (!path.endsWith(".js") || !path.startsWith("src/") || path.startsWith("src/_hbc/polyfills/")) continue;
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
  var mod = { exports: {} };
  __cache[path] = mod;
  __files[path](function (rel) { return __load(__resolve(path, rel)); }, mod, mod.exports);
  return mod.exports;
}
__load("src/_hbc/helpers.js");
var __hbc = __load("src/_hbc/registry.js");
for (var p in __files) if (p.indexOf("src/_hbc/") !== 0) __load(p);
print(__hbc.r(0));
`);
  return parts.join("\n");
}

test("prelude polyfills (a11): the export carries the bundle's extra prelude polyfill and boots with its global", async (t) => {
  const hermesc = requireHermesc(t, 96);
  if (hermesc === null) return;
  const vm = findHermesVm(96);
  if (vm === null) return t.skip("no Hermes VM (tools/hermes-vm)");
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-prelude-"));
  try {
    writeFileSync(join(dir, "bundle.js"), BUNDLE);
    const c = runHermesc(hermesc, ["-O", "-emit-binary", "-out=bundle.hbc", "bundle.js"], dir);
    assert.equal(c.status, 0, c.stderr);
    const r = await exportProject(join(dir, "bundle.hbc"), { substitute: "none", workers: 1 });
    const polyfills = [...r.files.keys()].filter((p) => p.startsWith("src/_hbc/polyfills/"));
    assert.equal(polyfills.length, 1, `exactly the one extra polyfill, got ${JSON.stringify(polyfills)}`);
    assert.match(polyfills[0]!, /^src\/_hbc\/polyfills\/fn\d+\.js$/);
    const text = r.files.get(polyfills[0]!)!;
    assert.match(text, /ExtraStream/);
    assert.doesNotMatch(text, /ErrorUtils|__r\b/);
    const config = r.files.get("metro.config.js")!;
    assert.match(config, /getPolyfills/);
    assert.ok(config.includes(JSON.stringify(polyfills[0]!.replace(/^src\//, "./src/"))), config);
    const js = join(dir, "boot.js");
    writeFileSync(js, bootScript(r.files, polyfills));
    assert.equal(execFileSync(vm.path, [js], { encoding: "utf8" }).trim(), "chunk:a");
    // Without the polyfill the module takes the other branch (the a11 bug).
    writeFileSync(js, bootScript(r.files, []));
    assert.equal(execFileSync(vm.path, [js], { encoding: "utf8" }).trim(), "no-stream");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prelude polyfills (a11): metro.config.js appends the extras to the toolchain's defaults, modern and legacy", () => {
  const extras = ["./src/_hbc/polyfills/fn86.js", "./src/_hbc/polyfills/fn83.js"];
  const modern = buildMetroConfigJs("0.81.5", extras);
  assert.match(modern, /getPolyfills: \(options\) => \[\.\.\.defaults\.serializer\.getPolyfills\(options\), \.\.\.extraPolyfills\]/);
  assert.ok(modern.indexOf("fn86") < modern.indexOf("fn83"), "original order kept");
  const legacy = buildMetroConfigJs("0.66.4", extras);
  assert.match(legacy, /require\("react-native\/rn-get-polyfills"\)\(\)/);
  assert.match(legacy, /\.\.\.extraPolyfills/);
  // No extras: the config is unchanged.
  assert.doesNotMatch(buildMetroConfigJs("0.81.5"), /getPolyfills/);
  assert.doesNotMatch(buildMetroConfigJs("0.66.4", []), /getPolyfills/);
});
