// src/export/registry.ts — docs/specs/29-export.md §4.4: the Metro-compatible
// `__d`/`__r` module registry and the runtime-helper prelude, as two real
// files in the export tree (`src/_hbc/registry.js`, `src/_hbc/helpers.js`).
// Derived from `buildLoaderIndexJs` (`src/split/index.ts`) minus the
// `Module._load` patch, which does not exist under Metro (§4.4's whole
// reason for being) — the shape (`__d`, `__r`, `importDefault`/`importAll`)
// is unchanged, so a cycle behaves exactly as the un-exported split tree's
// own loader already proved it does.
import { helperPrelude } from "../runtime/helpers.ts";

export function buildRegistryJs(substitutions: ReadonlyMap<number, string> = new Map(), instrument: boolean = false, bundleKind: "metro" | "webpack" | "none" = "metro"): string {
  const webpack = bundleKind === "webpack";
  // Spec 36 §4: a webpack factory is `(module, exports, __webpack_require__)`,
  // called with `this` = exports; a Metro one gets Metro's seven arguments.
  const callFactory = webpack
    ? `factory.call(mod.exports, mod, mod.exports, __hbc_wpRequire)`
    : `factory(globalThis, requireFn, importDefault, importAll, mod, mod.exports, entry.deps)`;
  const lines: string[] = [];
  lines.push(`// hbc2js export -- Metro-compatible module registry (docs/specs/29-export.md §4.4).`);
  lines.push(`// Same __d/__r shape as the --split tree's own loader (src/split/index.ts`);
  lines.push(`// buildLoaderIndexJs), minus the Module._load patch: Metro resolves`);
  lines.push(`// require() statically, so every dependency edge is a literal require()`);
  lines.push(`// call in the requiring file instead (src/export/rewrite.ts).`);
  lines.push(`//`);
  lines.push(`// __hbc_substituted (docs/specs/29-export.md §5, src/export/substitute.ts):`);
  lines.push(`// one entry per substituted package's boundary module id -- "r(id)" below`);
  lines.push(`// redirects to a real npm require() instead of the (deleted) local module`);
  lines.push(`// entry. This is where §5.2's call-form rewrite actually happens: it runs`);
  lines.push(`// at the exact original call site and time (an eager caller still calls`);
  lines.push(`// it at module-eval time, a lazy caller still calls it from inside its own`);
  lines.push(`// closure), so the eager/lazy deferral is preserved without rewriting any`);
  lines.push(`// call-site text (src/export/substitute.ts's own implementation note). Each`);
  lines.push(`// entry's require() call is a LITERAL string (never a variable): Metro's`);
  lines.push(`// dependency collector walks the whole module AST for require() calls with`);
  lines.push(`// a string-literal argument regardless of nesting, so this stays statically`);
  lines.push(`// resolvable even though the dispatch (which id) is a runtime lookup.`);
  lines.push(`"use strict";`);
  lines.push(``);
  lines.push(`var __hbc_registry = new Map();`);
  lines.push(`var __hbc_instances = new Map();`);
  lines.push(`var __hbc_substituted = {`);
  for (const [id, pkg] of substitutions) {
    lines.push(`  ${JSON.stringify(String(id))}: function () { return require(${JSON.stringify(pkg)}); },`);
  }
  lines.push(`};`);
  lines.push(``);
  if (instrument) {
    lines.push(`// --instrument=modules: per-module boot timing.`);
    lines.push(`// See this file's own doc comment above for the ring-buffer/flush contract.`);
    lines.push(`var __hbc_now = (function () {`);
    // The runtime's raw clock first: on RN >= 0.80 \`performance\` is the
    // app's own polyfill, whose now() calls a TurboModule (a native call the
    // un-instrumented app never makes; export-boot L4).
    lines.push(`  if (typeof globalThis.nativePerformanceNow === "function") {`);
    lines.push(`    return function () { return globalThis.nativePerformanceNow(); };`);
    lines.push(`  }`);
    lines.push(`  if (typeof globalThis.performance === "object" && globalThis.performance !== null && typeof globalThis.performance.now === "function") {`);
    lines.push(`    return function () { return globalThis.performance.now(); };`);
    lines.push(`  }`);
    lines.push(`  return function () { return Date.now(); };`);
    lines.push(`})();`);
    lines.push(`var __HBC_BOOT_RING_CAPACITY__ = 256;`);
    lines.push(`globalThis.__HBC_BOOT_TIMINGS__ = globalThis.__HBC_BOOT_TIMINGS__ || [];`);
    lines.push(`function __hbc_flushBootTimings() {`);
    lines.push(`  var ring = globalThis.__HBC_BOOT_TIMINGS__;`);
    lines.push(`  for (var i = 0; i < ring.length; i++) console.log("__HBC_BOOT_TIMING__ " + JSON.stringify(ring[i]));`);
    lines.push(`  ring.length = 0;`);
    lines.push(`}`);
    lines.push(`globalThis.__hbcFlushBootTimings = __hbc_flushBootTimings;`);
    lines.push(``);
  }
  lines.push(`function define(factory, id, deps) {`);
  lines.push(`  __hbc_registry.set(id, { factory: factory, deps: deps || [] });`);
  if (webpack) lines.push(`  __hbc_wpRequire.m[id] = factory;`);
  lines.push(`}`);
  if (webpack) lines.push(...webpackRequireLines());
  lines.push(``);
  lines.push(`function importDefault(id) {`);
  lines.push(`  var ns = r(id);`);
  lines.push(`  return ns && ns.__esModule ? ns : { default: ns };`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`function importAll(id) {`);
  lines.push(`  var ns = r(id);`);
  lines.push(`  if (ns && ns.__esModule) return ns;`);
  lines.push(`  var copy = {};`);
  lines.push(`  if (ns) for (var key in ns) if (Object.prototype.hasOwnProperty.call(ns, key)) copy[key] = ns[key];`);
  lines.push(`  copy.default = ns;`);
  lines.push(`  return copy;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`function r(id) {`);
  lines.push(`  var subFactory = __hbc_substituted[id];`);
  lines.push(`  if (subFactory !== undefined) return subFactory();`);
  lines.push(`  var inst = __hbc_instances.get(id);`);
  lines.push(`  if (inst !== undefined) return inst.exports;`);
  lines.push(`  var entry = __hbc_registry.get(id);`);
  lines.push(`  if (entry === undefined) throw new Error("hbc2js export registry: module " + id + " is not registered");`);
  lines.push(webpack ? `  var mod = { id: id, loaded: false, exports: {} };` : `  var mod = { id: id, exports: {} };`);
  if (webpack) lines.push(`  __hbc_wpRequire.c[id] = mod;`);
  lines.push(`  __hbc_instances.set(id, mod);`); // cache before running: tolerates circular deps
  lines.push(`  var requireFn = function (depId) { return r(depId); };`);
  lines.push(`  requireFn.importDefault = importDefault;`);
  lines.push(`  requireFn.importAll = importAll;`);
  // A plain call, as Metro's require makes it: a sloppy factory's `this` is
  // then the global object (a UMD polyfill installs onto it). `entry.factory(...)`
  // would bind `this` to the registry entry (docs/BUGS.md, BlueWallet TextDecoder).
  lines.push(`  var factory = entry.factory;`);
  if (instrument) {
    // Spec 33 §4(b): the boot-proof probe, keyed by ORIGINAL module id. A
    // host that defines \`__HBC_BOOT_PROBE__\` (the headless boot proof)
    // sees enter/exit/throw; on a device it is undefined and costs one read.
    lines.push(`  var __hbc_probe = globalThis.__HBC_BOOT_PROBE__;`);
    lines.push(`  if (typeof __hbc_probe !== "function") __hbc_probe = null;`);
    lines.push(`  if (__hbc_probe !== null) __hbc_probe("enter", id);`);
    lines.push(`  var __hbc_t0 = __hbc_now();`);
    lines.push(`  try {`);
    lines.push(`    ${callFactory};`);
    lines.push(`  } catch (e) {`);
    lines.push(`    if (__hbc_probe !== null) __hbc_probe("throw", id, e);`);
    lines.push(`    throw e;`);
    lines.push(`  }`);
    lines.push(`  if (__hbc_probe !== null) __hbc_probe("exit", id, mod.exports);`);
    // Under the probe host the timing ring stays silent: a flush is a
    // console.log, i.e. a nativeLoggingHook call the original never makes
    // (export-boot L4), and the probe already observes every factory.
    lines.push(`  if (__hbc_probe === null) {`);
    lines.push(`    var __hbc_dt = __hbc_now() - __hbc_t0;`);
    lines.push(`    var __hbc_ring = globalThis.__HBC_BOOT_TIMINGS__;`);
    lines.push(`    __hbc_ring.push({ id: id, t0: __hbc_t0, dt: __hbc_dt });`);
    lines.push(`    if (__hbc_ring.length >= __HBC_BOOT_RING_CAPACITY__) __hbc_flushBootTimings();`);
    lines.push(`  }`);
  } else {
    lines.push(`  ${callFactory};`);
  }
  if (webpack) lines.push(`  mod.loaded = true;`);
  lines.push(`  return mod.exports;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`module.exports = { define: define, r: r, importDefault: importDefault, importAll: importAll${webpack ? ", wpRequire: __hbc_wpRequire" : ""} };`);
  lines.push(``);
  return lines.join("\n");
}

/** Spec 36 §4: the `__webpack_require__` a webpack factory receives: `r(id)`
 *  plus webpack's standard runtime helpers, written from webpack's documented
 *  semantics (not copied from any runtime). Everything is in one bundle, so
 *  chunk loading (`e`) resolves at once. */
function webpackRequireLines(): string[] {
  return [
    ``,
    `function __hbc_wpRequire(id) { return r(id); }`,
    `__hbc_wpRequire.m = {};`,
    `__hbc_wpRequire.c = {};`,
    `__hbc_wpRequire.p = "";`,
    `__hbc_wpRequire.g = globalThis;`,
    `__hbc_wpRequire.amdO = {};`,
    `__hbc_wpRequire.repack = { shared: { enqueuedResolvers: [] } };`,
    `__hbc_wpRequire.o = function (obj, prop) { return Object.prototype.hasOwnProperty.call(obj, prop); };`,
    `__hbc_wpRequire.d = function (exports, definition) {`,
    `  for (var key in definition) {`,
    `    if (__hbc_wpRequire.o(definition, key) && !__hbc_wpRequire.o(exports, key)) Object.defineProperty(exports, key, { enumerable: true, get: definition[key] });`,
    `  }`,
    `};`,
    `__hbc_wpRequire.r = function (exports) {`,
    `  if (typeof Symbol !== "undefined" && Symbol.toStringTag) Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });`,
    `  Object.defineProperty(exports, "__esModule", { value: true });`,
    `};`,
    `__hbc_wpRequire.n = function (module) {`,
    `  var getter = module && module.__esModule ? function () { return module["default"]; } : function () { return module; };`,
    `  __hbc_wpRequire.d(getter, { a: getter });`,
    `  return getter;`,
    `};`,
    `__hbc_wpRequire.t = function (value, mode) {`,
    `  if (mode & 1) value = __hbc_wpRequire(value);`,
    `  if (mode & 8) return value;`,
    `  if (typeof value === "object" && value) {`,
    `    if ((mode & 4) && value.__esModule) return value;`,
    `    if ((mode & 16) && typeof value.then === "function") return value;`,
    `  }`,
    `  var ns = Object.create(null);`,
    `  __hbc_wpRequire.r(ns);`,
    `  var def = {};`,
    `  for (var cur = (mode & 2) && value; (typeof cur === "object" || typeof cur === "function") && cur !== null && cur !== Object.prototype; cur = Object.getPrototypeOf(cur)) {`,
    `    Object.getOwnPropertyNames(cur).forEach(function (key) { if (!(key in def)) def[key] = function () { return value[key]; }; });`,
    `  }`,
    `  def["default"] = function () { return value; };`,
    `  __hbc_wpRequire.d(ns, def);`,
    `  return ns;`,
    `};`,
    `__hbc_wpRequire.e = function () { return Promise.resolve(); };`,
    `__hbc_wpRequire.nmd = function (module) { module.paths = []; if (!module.children) module.children = []; return module; };`,
    `__hbc_wpRequire.hmd = function (module) {`,
    `  module = Object.create(module);`,
    `  if (!module.children) module.children = [];`,
    `  Object.defineProperty(module, "exports", { enumerable: true, set: function () { throw new Error("hbc2js export: an ES module may not assign module.exports (module " + module.id + ")"); } });`,
    `  return module;`,
    `};`,
    ``,
  ];
}

/** `src/_hbc/helpers.js` — the `__hbc_b_*` runtime helpers `helpersUsed`
 *  names (`SplitResult.helpersUsed`, exposed by `splitProject` for exactly
 *  this reuse), assigned onto `globalThis` so a module body's free
 *  references to them (unchanged by export, same as `--split`) keep
 *  resolving. Written as its own file (not inlined into `registry.js`) so a
 *  bundle with zero helper usage still produces a real, near-empty file
 *  rather than a conditional branch in `registry.js`'s own shape. */
export function buildHelpersJs(helpersUsed: readonly string[]): string {
  const lines: string[] = [];
  lines.push(`// hbc2js export -- runtime helper prelude (docs/specs/29-export.md §4.4).`);
  lines.push(`// Installs every __hbc_b_* helper a module body in this tree references as a`);
  lines.push(`// free global, same set src/runtime/helpers.ts's helperPrelude() computed for`);
  lines.push(`// the un-exported --split tree's own index.js.`);
  lines.push(`"use strict";`);
  lines.push(``);
  const prelude = helperPrelude(helpersUsed);
  if (prelude.names.length > 0) {
    lines.push(`Object.assign(globalThis, (function () {`);
    lines.push(prelude.code);
    lines.push(`  return { ${prelude.names.map((n) => `${n}: ${n}`).join(", ")} };`);
    lines.push(`})());`);
  } else {
    lines.push(`// No runtime helper is used anywhere in this tree.`);
  }
  lines.push(``);
  return lines.join("\n");
}
