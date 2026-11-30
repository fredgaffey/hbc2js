// tests/gate/native/host-receivers.test.ts
// docs/specs/27-native-side.md L3 "receiver tracking", second round
// (2026-11-30 12-app sweep residue): (a) a host value stored in a captured
// local (`var NativeModules = _rn.NativeModules;` read from a closure through
// an environment slot) is still a proven receiver; (b) `requireNativeComponent`
// is a receiver too: with host-members present a `js-only` component needs
// the literal passed to a value proven to BE `requireNativeComponent`, not
// any literal in a function that mentions it; (c) a webpack (Re.Pack) factory
// `(module, exports, __webpack_require__)` with numeric `__webpack_require__(N)`
// is walked like a Metro factory (one real webpack app had 0 host rows).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { findHermesc, runHermesc } from "../../support/hermesc.ts";
import { splitProject } from "../../../src/split/index.ts";
import { writeArtifact } from "../../../src/artifact/write.ts";
import { buildSeams, readJsSeamTables, type SeamJsTables } from "../../../src/native/seams.ts";
import type { NativeModuleRow } from "../../../src/native/schema.ts";
import type { FunctionRow, HostMemberRow } from "../../../src/artifact/schema.ts";

function artifactTables(bytes: Buffer): SeamJsTables {
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-host-receivers-"));
  try {
    writeArtifact({ bytes, splitResult: splitProject(bytes, {}), outDir: dir, passes: {}, strictEnv: false, form: "flat" });
    const js = readJsSeamTables(dir)!;
    assert.ok(js.hostMembers !== undefined, "index/host-members.jsonl must be written");
    return js;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const named = (js: SeamJsTables, host: string): string[] => [...new Set(js.hostMembers!.filter((r) => r.host === host).map((r) => js.strings.get(r.sid)!))].sort();

test("fixture 66: a NativeModules value captured in a module-top local is a receiver from the nested closure", () => {
  const js = artifactTables(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "66-native-module-seams", "v96.hbc")));
  // Two closures read `.Crypto` off NativeModules: `useCrypto` (inline
  // `_rn.NativeModules`) and `useCryptoModuleTop` (through the captured local).
  const fns = new Set(js.hostMembers!.filter((r) => r.host === "NativeModules" && js.strings.get(r.sid) === "Crypto").map((r) => r.fn));
  assert.equal(fns.size, 2, JSON.stringify(js.hostMembers));
});

test("fixture 66: requireNativeComponent('Y') off the proven react-native module is a host row", () => {
  const js = artifactTables(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "66-native-module-seams", "v96.hbc")));
  assert.deepEqual(named(js, "requireNativeComponent"), ["Y"]);
});

const WEBPACK = `(function () {
  var __webpack_modules__ = {
    5: function (module, exports, __webpack_require__) {
      exports.NativeModules = { WpMod: { go: function () { return "go"; } } };
      exports.requireNativeComponent = function (n) { return "c:" + n; };
    },
    6: function (module, exports, __webpack_require__) {
      var rn = __webpack_require__(5);
      var NM = rn.NativeModules;
      exports.run = function () { return NM.WpMod.go() + rn.requireNativeComponent("WpView"); };
      exports.direct = function () { return rn.NativeModules.WpOther; };
    }
  };
  var __webpack_module_cache__ = {};
  function __webpack_require__(moduleId) {
    var cached = __webpack_module_cache__[moduleId];
    if (cached !== undefined) return cached.exports;
    var module = (__webpack_module_cache__[moduleId] = { id: moduleId, exports: {} });
    __webpack_modules__[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;
  }
  print(__webpack_require__(6).run());
})();
`;

test("webpack factory: __webpack_require__(N) values are walked (NativeModules + requireNativeComponent receivers)", (t) => {
  const hermesc = findHermesc(96);
  if (hermesc === null) return t.skip("hermesc v96 not available");
  const dir = mkdtempSync(join(tmpdir(), "hbc2js-host-wp-"));
  try {
    writeFileSync(join(dir, "wp.js"), WEBPACK, "utf8");
    const out = join(dir, "wp.hbc");
    const r = runHermesc(hermesc, ["-O", "-emit-binary", `-out=${out}`, "wp.js"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(out));
    const bytes = readFileSync(out);
    assert.equal(splitProject(bytes, {}).bundleKind, "webpack");
    const js = artifactTables(bytes);
    assert.deepEqual(named(js, "NativeModules"), ["WpMod", "WpOther"]);
    assert.deepEqual(named(js, "requireNativeComponent"), ["WpView"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const STR = ["requireNativeComponent", "RealView", "notAView", "RNView"];
const sid = (s: string): number => STR.indexOf(s);
const fnRow = (fn: number): FunctionRow => ({ fn, name: null, params: 0, module: null, parent: null, kind: "normal", offset: 0, size: 0, rendersJsx: false });
const viewManager = (name: string): NativeModuleRow => ({
  key: `native:module:${name}`,
  jsName: name,
  kind: "viewmanager",
  implClass: `native:type:Lcom/example/${name}Manager;`,
  methods: [],
  nameEvidence: "annotation",
  firstParty: null,
});

function componentTables(hostMembers: readonly HostMemberRow[] | undefined): SeamJsTables {
  return {
    strings: new Map(STR.map((s, i) => [i, s])),
    // fn 1: `_rn.requireNativeComponent("RealView"); log("notAView"); ... "RNView"`.
    stringUses: [
      { sid: sid("requireNativeComponent"), fn: 1, role: "property-get", n: 0 },
      { sid: sid("RealView"), fn: 1, role: "call-arg-literal", n: 0 },
      { sid: sid("notAView"), fn: 1, role: "call-arg-literal", n: 0 },
      { sid: sid("RNView"), fn: 1, role: "literal", n: 0 },
    ],
    globals: [],
    functions: [fnRow(1)],
    ...(hostMembers !== undefined ? { hostMembers } : {}),
  };
}

test("with host-members present, a requireNativeComponent js-only row needs a receiver-proven literal", () => {
  const rows = buildSeams(componentTables([{ fn: 1, host: "requireNativeComponent", sid: sid("RealView"), n: 1 }]), [viewManager("RNView")]);
  const jsOnly = rows.filter((r) => r.status === "js-only");
  assert.deepEqual(jsOnly.map((r) => r.jsName), ["RealView"]);
  assert.equal(jsOnly[0]!.jsEvidence!.resolved, "points-to");
  // Exact-name co-occurrence with a real view manager still links.
  assert.equal(rows.find((r) => r.jsName === "RNView")!.status, "linked");
});

test("without host-members the requireNativeComponent channel keeps the loose rule", () => {
  const jsOnly = buildSeams(componentTables(undefined), [viewManager("RNView")]).filter((r) => r.status === "js-only").map((r) => r.jsName);
  assert.deepEqual(jsOnly.sort(), ["RealView", "notAView"]);
});
