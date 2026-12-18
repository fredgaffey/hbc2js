# 29 — `hbc2js export`: a bundle becomes a React Native project tree

**Status: 6d LANDED (2026-09-19).** The offline build proof:
`tests/gate/export/build.test.ts` (sweep-gated) exports the held-out
react-navigation-example-0.85.3 app (`--tier flat --substitute none`) and
bundles it with Metro's own programmatic API (`loadConfig`/`runBuild` --
`@react-native-community/cli` is not installed, so `npx react-native bundle`
cannot be used), resolving node_modules from this repo's own pinned
devDependencies (a symlink plus an explicit `watchFolders` entry for the
symlink's real target -- Metro reports a watched file's realpath, which must
itself be inside a watched root or every transform fails "Failed to get the
SHA-1 for"), no npm install, no network. This is what caught a real bug, not
a hypothetical one: `buildIndexJs` (`src/export/boilerplate.ts`) hardcoded
`require("./src/index.js")` for the entry module, which was only ever
correct by coincidence (when the entry module happened to be named
`index.js` by the name-overlay heuristic) -- on the held-out app the real
entry module's own bucket is `vendor` (`moduleOwnership` attributes it to
`react-native`, a known granularity-problem case, 6c's own Gotchas), so its
real path is `src/_vendor/react-native/module_986.js` and the hardcoded
require resolved nothing at all. Fixed by threading the entry module's real
`ExportModuleInfo.path` through `buildIndexJs`; a new `unresolved` kind,
`entry-module-path-unknown`, covers the (unobserved) case where the entry
module's id resolves but its path does not (substituted away). `--substitute
safe` (the CLI default) is not used by the build-proof test: it correctly
redirects two of the held-out app's packages
(`react-native-gesture-handler`, `@react-native-async-storage/async-storage`)
to their real npm names, but this repo's own devDependencies do not include
either (an install-side proof, not this test's job) -- `--substitute none`
keeps the tree self-contained under `src/_vendor`, which is what makes an
install-free, network-free assertion possible at all. Measured: export+build
9.9s wall (React Native template tree, ~10s per this test's own timing);
the Metro build step alone (excluding export) is ~0.6s; output bundle
9.68 MB. 

Previously: 6c LANDED (2026-09-18). `src/export/substitute.ts`'s
`planSubstitutions` implements §5's S1-S4 boundary analysis for real, over
the same `DepEdge[]` graph §7.1 already built (`ModuleEntry.deps`, no second
analysis) and `DepsReport.moduleOwnership`. `--substitute` defaults to
`safe` (was the only unimplemented CLI option; `none` is still the §5.3
escape hatch, unconditionally the empty plan). Measured: on rn-template,
`react-native` is the only package with `own(P)` nonempty and it correctly
REFUSES (13 boundary modules, `multi-entry-package`; 11 since embedded-package reattribution, §5.2) — zero substitutions,
matching the spec's own "a bundle that builds needs no dependency
substitution at all" framing (§0); on the held-out
react-navigation-example-0.85.3, 2 packages substitute cleanly
(`react-native-gesture-handler`, own(P) size 1, zero leaks;
`@react-native-async-storage/async-storage`, own(P) size 6) and 7 packages
refuse as `multi-entry-package` (`react-native` itself, `react`, both
`@react-navigation/*` families, `react-native-screens`). One real
implementation deviation from §5.2's literal text, documented in
`src/export/substitute.ts`: the call-site rewrite
("eager edge -> hoisted `var _P = require('P')`; lazy edge -> inline
`require('P')` at the call site") assumes a literal `require(...)` call
exists at the call site, which is true only at `--tier flat`
(`src/split/rewrite.ts`'s literal text) and never at `--tier passes`/`jsx`
(the pass ladder's copy-propagation already resolves the require to a direct
call on the require PARAMETER before any such text exists — the same
tier-dependent shape 6a's Gotcha found for ordinary requires). Substitution
is implemented instead as an id-level redirect inside the shared registry
file (`src/export/registry.ts`'s `__hbc.r`, `__hbc_substituted`, one literal
`require("<package>")` per substituted package so Metro's static resolver
still sees it) — behaviourally equivalent (same call site, same call time,
so eager/lazy deferral is preserved automatically) and uniform across every
tier, at the cost of not producing the literal per-call-site text the spec's
prose describes. `tests/gate/export/substitutions.test.ts` gained a
non-vacuous held-out-app case (sweep-gated, `--tier flat` for speed):
asserts a real substitution happens, names it
(`react-native-gesture-handler`), and asserts the registry's redirect is a
literal (Metro-resolvable) `require()` call, not a dynamic one.

Previously: 6b LANDED (2026-09-18). `src/export/index.ts` now runs ONE flat
(no-passes) `splitProject` call for parse+analysis and renders every module
individually off `SplitResult.analysis` (`src/export/tiers.ts`'s
`renderModuleTiered` -> `renderModuleReadable`, lane item 4) instead of one
whole-bundle pass-ladder emit: §7.2's `rendersJsx`-driven per-module tier
selection (`--tier jsx` renders `jsx` only for a module the index tags
`rendersJsx`, `passes` for the rest — no module pays for `jsx-recover`
unless it can use it) and §7.3's three-rung fallback ladder (readable render
-> the flat `--split` text -> the empty-factory stub for an unreachable
factory) are both real: a per-function or per-pass failure downgrades only
that module (never aborts the whole export), and `EXPORT.json`'s
`modules[].tier`/`tierDowngradeReason`/`unresolved[]` record exactly which
rung each module landed on and why (`src/export/manifest.ts`'s
`buildExportManifest`, which also asserts the §6 coverage invariant
internally, not only in the gate test). `modules[].eagerDeps`/`lazyDeps` are
now real counts off `index/modules.json`'s `DepEdge[]` (§7.1 point 3), not a
placeholder. `--substitute none` is still the only behaviour (`substitute`
itself is `src/export/substitute.ts`, not written yet — the
manifest's `substitutions` array is always empty and `dependencies` covers
every confirmed package). All 16 acceptance tests under `tests/gate/export/`
pass (1 sweep-gated); `manifest.test.ts` gained two tests exercising §7.2 and
§7.3 directly (the held-out committed fixture, rn-template, renders every
module cleanly at tier `passes`/`jsx` with no natural downgrade to exercise
end-to-end, so the fallback-ladder rungs are exercised as a forced-failure
unit case against a real `ModuleAnalysis`, same approach
`tests/gate/emit/scoped-decompile.test.ts` already uses for the render
function underneath). Remaining implementation: `--substitute safe`.

This is a tool spec, not a pass-ladder rung. Like spec 08 it never touches the
bytes between a factory function's `{` and `}` — it decides *which file each
module lands in*, *what specifier each dependency edge is written as*, and
*what boilerplate surrounds the tree*. Every semantic guarantee the pass ladder
and the harness already give a module body survives export unchanged.

## 0. Finish line, and what this spec is NOT

**Finish line for the implementation of this spec:** on the held-out fixture
`tests/fixtures/bundles/react-navigation-example-0.85.3`,

```
hbc2js export react-navigation-example.debug.hbc --out /tmp/exported
cd /tmp/exported && npm install && npx react-native bundle \
  --entry-file index.js --platform android --dev false --bundle-output /tmp/out.bundle
```

both succeed. **Booting the result on a device or emulator is explicitly a
later spec** — see §8.

That choice of finish line is deliberate and it is what makes the whole design
tractable: *a bundle that builds needs no dependency substitution at all*. A
tree in which every one of the bundle's modules is vendored locally, with only
the RN toolchain installed from npm, satisfies the finish line. Substitution
(§5) is therefore built on top of a tree that is already known to build, never
as a precondition for it, and its failure mode is always "fall back to the
vendored module", never "the tree no longer builds".

## 1. Where this sits in the pipeline

```
bundle.hbc
   |
   |-- splitProject (src/split/index.ts)          module_<id>.js x N + MODULES.json
   |-- buildSemanticIndexes (src/artifact/*)      index/modules.json: DepEdge[] (eager/lazy,
   |                                              spec 10 §2.6), rendersJsx, fnOwnership
   |-- runDeps (src/deps/*)                       DepsReport: confirmedDeps, moduleOwnership
   |-- segregateSplitTree (src/split/segregate.ts) id -> bucket + name (spec 08)
   |-- renderModuleReadable (src/split/render-module.ts)  per-module readable render (lane item 4)
   |
   v
hbc2js export  (THIS SPEC)
   |
   v  a directory `npm install` and `npx react-native bundle` accept
```

`export` **calls** those five; it reimplements none of them. In particular it
performs exactly ONE `splitProject` parse+analysis for the whole run and feeds
every per-module render off that same `SplitResult.analysis` (never re-parse per module).

## 2. CLI

```
hbc2js export <bundle.hbc> --out <dir> [options]

  --out <dir>              required; the project tree root
  --overwrite              allow a non-empty --out (default: refuse, spec 10 §1.3)
  --tier passes|flat|jsx   per-module render tier ceiling (default: passes)
  --names <overlay>        naming overlay applied at render (docs/RENAME.md)
  --deps-report <file>     reuse a previous `hbc2js deps --json` report instead
                           of re-running deps (the expensive stage)
  --substitute none|safe   library-module substitution policy (§5; default: safe)
  --app-name <name>        override the recovered AppRegistry name (§4.2)
  --rn-version <x.y.z>     override the detected React Native version (§4.3)
  --instrument=modules     wrap every module factory's execution with a boot
                           timer (§4.5); default:
                           off, output byte-for-byte unchanged
  --json                   print the export manifest to stdout instead of a
                           human summary (stderr keeps the progress lines)
```

Exit codes and error taxonomy follow `src/errors.ts` as every other verb does.
`export` never partially writes: it builds the whole file map in memory and
writes it in one pass, exactly like `writeSegregateResult`.

## 3. Directory layout

```
<out>/
  package.json            # §4.3 dependencies (exact pins) + scripts
  app.json                # §4.2 {"name": <registerComponent name>, "displayName": ...}
  babel.config.js         # module.exports = {presets: ["module:@react-native/babel-preset"]}
  metro.config.js         # @react-native/metro-config defaults, unmodified
  index.js                # §4.1 the RN entry: boots the registry, runs the entry module
  .gitignore              # node_modules/, *.bundle, .metro-*
  EXPORT.json             # §6 the manifest: every substitution, every unresolved item
  src/
    _hbc/
      registry.js         # §4.4 the Metro-compatible __d/__r module registry
      helpers.js          # §4.4 the runtime helpers split emits (__hbc_b_*)
    index.js              # the entry module (MODULES.json "entry")
    App.js                # spec 08 §2.1 step 2, when distinct from the entry
    screens/<Name>.js     # spec 08 §3.2
    navigation/<Name>.js  # spec 08 §3.1
    store/<name>.js       # spec 08 §3.3
    components/<Name>.js  # spec 08 §3.4
    module_<id>.js        # app module with no naming signal (spec 08 fallback)
    _vendor/
      <pkg>/module_<id>.js    # library module owned by a named package, NOT substituted
      _anon/module_<id>.js    # anonymous library module (classify "library", no owner)
    _unclassified/module_<id>.js   # classification "unknown" (spec 08 §4 no silent loss)
```

### 3.1 `node_modules/` is never written by `export`

Spec 08's segregated tree puts library modules under `node_modules/<pkg>/`.
An **export tree must not**: `npm install` owns that directory, and it will
merge decompiled files into a real installed package, or silently shadow one.
`export` therefore **re-roots** segregate's buckets:

| segregate path (spec 08 §2) | export path |
|---|---|
| `node_modules/<pkg>/module_N.js` | `src/_vendor/<pkg>/module_N.js` |
| `node_modules/_vendor/module_N.js` | `src/_vendor/_anon/module_N.js` |
| `src/...` | `src/...` (unchanged) |
| `_unclassified/module_N.js` | `src/_unclassified/module_N.js` |

Spec 08 is unchanged by this: the re-rooting is a pure path rewrite `export`
owns, applied to `SegregatedModuleInfo.newPath` after `segregateSplitTree`
returns.

### 3.2 Module id to path mapping — one function, one source of truth

`exportPathForModule(id)` is the only place a module id becomes a path:

1. `SegregatedModuleInfo.newPath` for `id`, re-rooted per §3.1.
2. If segregate produced no entry for `id` (it cannot today, spec 08 §4
   guarantees coverage; belt and braces): `src/_unclassified/module_<id>.js`,
   with an `unresolved` manifest row.

Every dependency specifier in every emitted file, every manifest `path`, and
`index.js`'s own entry reference is computed from this one map — a specifier
is a POSIX relative path from the requiring file's directory to the target,
always beginning `./` or `../` (Metro requires that; a bare specifier is a
package name and would be resolved out of `node_modules/`).

## 4. Boilerplate, and how the tree actually loads

### 4.1 `index.js` (project root)

```js
// hbc2js export -- React Native entry point.
require("./src/_hbc/helpers.js");   // installs __hbc_b_* on globalThis
var __hbc = require("./src/_hbc/registry.js");  // installs __d / __r
require("./src/_vendor/react-native/module_48.js");  // run-before-main (spec 33 L1)
require("./src/module_986.js");     // the entry module's REAL export-tree path,
                                     // whatever bucket it landed in -- never a
                                     // literal "./src/index.js" guess (queue
                                     // item 6d, build-proof: that path is only
                                     // ever right by coincidence, e.g. when the
                                     // name-overlay heuristic separately named
                                     // some other module `index.js`)
__hbc.r(48);                        // a file require only REGISTERS; factories run
__hbc.r(986);                       // in the original's top-level __r order
```

The decompiled entry module's own body is what calls
`AppRegistry.registerComponent(name, factory)` — `export` does not synthesise a
second registration, which would double-register the app. When the entry module
could not be resolved (`MODULES.json.entry === null`), `index.js` is emitted
with the registry boot only plus a loud header comment, and an `unresolved`
manifest row of kind `no-entry-module` is written. When the entry module id
*is* resolved but its export-tree path is not (it was substituted away —
possible in principle, not observed on either measured fixture), the same
registry-boot-only shape is emitted with a `entry-module-path-unknown` row
instead. The tree still builds in both cases; it would not boot.

### 4.2 `app.json`

`name` is, in priority order: `--app-name`; the `registerComponent` app name
spec 08 §2.1 step 2 already recovers (measured 1/1 on rn-template:
`HelloHermes072`); otherwise `DecompiledApp`. `displayName` mirrors `name`.
The manifest records `app.nameSource` as `flag` | `registerComponent` |
`fallback`, so a fallback name is never mistaken for a recovered one.
`index.js`'s registration must agree with `app.json`'s `name` or the RN host
finds no component — the acceptance test in §9 checks exactly that agreement.

### 4.3 `package.json` and where versions come from

Two disjoint groups, with two different provenances, both recorded per package
in the manifest:

- **`dependencies`** — every package the deps stage detected, at any
  evidence level (`exportDependencies`, `src/export/boilerplate.ts`):
  `confirmedDeps` (exact pins; react/react-native versions read from the
  bundle's own constants carry level `bundle-string`), then `guessedDeps`,
  `hintedDeps` (native-module names, `expo` implied by Expo SDK modules) and
  native-channel deps. A detection with no version evidence gets the Expo SDK
  line for the detected RN (`~55.0.0` for RN 0.83) when it is an `expo*`
  package not in the table, else `*` (noted `unpinned` in EXPORT.json).
  When the detected RN maps to an Expo SDK whose own react-native pin matches,
  `src/export/expo-bundled-modules.json` (generated by
  `tools/gen-expo-bundled-modules.mjs` from each SDK's `bundledNativeModules.json`;
  source expo version and sha256 recorded per SDK) pins name-only deps and
  overrides conflicting signature versions (e.g. reanimated 3.19.5 -> 4.2.1 under
  SDK 55), with the reason in the dependency's `note`; reanimated >= 4 also gets
  its `react-native-worklets` peer. A name-only dependency the Expo table does not
  pin (every bare-RN app, and non-table packages) is pinned from
  `src/export/rn-compat.json` (`tools/gen-rn-compat.mjs`, npm registry packuments):
  the newest version whose declared `react-native` peer range admits the detected
  RN, else the newest version published by the end of that RN minor line; the
  evidence is the dependency's `note`, the source stays `deps-*-name-only`. Siblings
  in peer-linked families (`@react-navigation/*`, `@react-native-firebase/*`)
  are pinned independently by signature, often at the lowest version of an
  identical-content run, so two exact pins can contradict a declared peer
  (corpus a19/a22: native 7.0.0 beside stack 7.10.24, peer native ^7.3.18,
  npm ERESOLVE). `src/export/peer-ranges.json` (`tools/gen-peer-ranges.mjs`,
  in-family peerDependencies from the registry packuments) raises the lower
  sibling to the peer range's floor, never lowering, never touching a
  bundle-string version, and only when the raised version still satisfies
  every other present sibling's peer on it (else the conflict is left for
  npm to report). `--legacy-peer-deps` is not used: the original apps
  installed with consistent peers. The Expo table covers SDK 50-58 (RN
  0.73-0.88). `expo*`
  packages are reported only with expo-modules-core evidence (docs/DEPS.md, probe
  gate). Bundle-evidenced versions are never
  overridden. A bundle using react-navigation's 7.x-only static API
  (`createStaticNavigation`) replaces 6.x signature versions of the
  `@react-navigation/*` packages with `^7.0.0`. EXPORT.json's `dependencies.<pkg>.source` records the
  evidence level (`deps-confirmed`, `deps-bundle-string`, `deps-guessed`,
  `deps-hint`, `deps-native-channel`; a `-name-only` suffix means the version is
  a derived placeholder, not evidence). `guessed-not-installed` is no longer
  emitted: guesses are installed, and labelled.
- **`devDependencies`** — the build toolchain, which is *not derivable from the
  bundle at all*: `@react-native/babel-preset`, `@react-native/metro-config`,
  `@react-native-community/cli`, `metro`/`metro-react-native-babel-*` (per RN
  minor), `@babel/core`. These come from a static table
  `TOOLCHAIN_FOR_RN` keyed by React Native minor version, sourced from the
  official RN template for that minor and cross-checked against
  `docs/TOOLCHAIN.md`'s HBC-to-RN table. The RN version itself is
  `--rn-version`, else `DepsReport.reactNativeVersion`; if that is `null` the
  export picks the newest RN minor whose `HBC_TO_RN_RANGE` entry contains the
  bundle's `hbcVersion` and records `reactNative.source: "hbc-range"` plus an
  `unresolved` row. `reactNativeVersionConsistentWithHbc` is copied into the
  manifest verbatim — a `false` there is a warning line on stderr, never a
  refusal to export. Table maintenance is manual.

`scripts` are the RN template's (`start`, `android`, `ios`, plus a `bundle`
script spelling out the §0 command so the finish line is one `npm run bundle`).
`private: true`. No lockfile is written.

### 4.4 The registry: making a Metro-built tree behave like a Metro bundle

The split tree's own `index.js` loader is **Node-only** — it patches
`Module._load` to map `require("./module_N.js")` onto `__r(N)`
(`src/split/index.ts` `buildLoaderIndexJs`). Metro has no `Module._load`, and
Metro resolves `require()` **statically**: every dependency edge must appear in
the requiring file as `require("<string literal>")` or Metro will not put the
target in the bundle. This is the single hardest constraint in the spec and it
dictates the file shape.

Each exported module file is:

```js
// hbc2js export -- module 4111 (tier: passes; source fn#1234; app)
var __hbc = require("../_hbc/registry.js");
function factory(global, require, importDefault, importAll, module, exports, dependencyMap) {
  ...unchanged decompiled body, whose dependency calls read require('./module_72.js')...
}
__hbc.define(factory, 4111, [72, 1710]);
// dependency registration edges (Metro resolves these statically):
require("./components/Button.js");
require("../_vendor/@babel/runtime/module_72.js");
```

Rules that make this correct:

1. **`__hbc.define` runs before any registration `require`.** In a registration
   cycle A -> B -> A, B's re-entry into A returns A's not-yet-populated CJS
   exports — harmless, because a registration require is evaluated for its side
   effect only and its return value is discarded. Since every file's `define`
   has run by the time any factory runs, `__r` never sees an unregistered id.
2. **The body's own `require('./module_N.js')` calls are rewritten to
   `__hbc.r(N)`** — a numeric id call, so module-level cycles behave exactly as
   they do under Metro (the exports object exists before the factory runs, a
   cycle sees a partial object), which is exactly what the original bundle did.
   `src/split/rewrite.ts` already produced those literal call sites; export
   rewrites them one more time and records the count.
3. **Registration requires are emitted for eager AND lazy edges alike** (§7.1):
   registration is a `__d` call, it never runs a factory, so it costs nothing
   and it is what makes Metro include the file. Laziness is preserved by `__r`,
   not by where the `require` sits.
4. `src/_hbc/registry.js` is a ~40-line file (`__d`, `__r`, the `importDefault`
   / `importAll` interop helpers `buildLoaderIndexJs` already emits) with the
   `Module._load` patch deleted. `src/_hbc/helpers.js` holds the `__hbc_b_*`
   runtime helpers split reports in `helpersUsed`, assigned onto `globalThis`
   so module bodies keep referring to them as free names, unchanged.

### 4.5 `--instrument=modules`: per-module boot timing

A pure add-on, off by default: it only changes `src/_hbc/registry.js`
(`buildRegistryJs`'s `instrument` parameter), never a per-module file, and
never `entry.factory`'s arguments/return value. `r(id)` (§4.4) is the ONE
place every registered factory actually runs, so wrapping it there times
every module exactly once. A clock read straddles the unchanged
`entry.factory(...)` call; the elapsed time is pushed as `{id, t0, dt}` onto
the `globalThis.__HBC_BOOT_TIMINGS__` ring buffer (capacity 256, then
auto-flushed; also flushable on demand via `globalThis.
__hbcFlushBootTimings()`). Clock: `globalThis.performance.now()` when
present, else `Date.now()` -- never a Node-only API a bundled RN tree cannot
rely on. Flush target is `console.log("__HBC_BOOT_TIMING__ " +
JSON.stringify(record))` lines ONLY -- Metro's runtime `require()` only
accepts a numeric dependency-map id once bundled, so no code inside the tree
can safely open a real file; "to file" is achieved by the operator
capturing the console/logcat/os_log stream outside the runtime, the same
convention as the device tool's own `HBC2JS_DEVICE_MARKER` lines.
`tools/perf/summarize-modules.mjs <dump> <EXPORT.json>` reads that captured
stream (marker-prefixed or bare JSON lines, either accepted) and joins each
id to a package through the SAME run's own `EXPORT.json` `modules[]` array
(`owner`, falling back to `bucket` for an app-tree module, `"unknown"` only
for an id absent from the index entirely) -- not the P2.1 `modules.json`/
`functions.jsonl` artifact stack (spec 10), which carries no package field
at all; EXPORT.json is the right join here.

### 4.6 Offline bundling check: the installed toolchain, the tree unchanged

An exported tree names the toolchain of the app it came from (§4.3): an RN 0.72
app gets `metro-react-native-babel-preset` 0.77 / metro 0.76 in
`babel.config.js` and `package.json`. This repo pins one toolchain (RN 0.85.3),
so the offline check (`src/export/offline-check.ts`, used by the gate) cannot
resolve those names and Metro dies at "Cannot find module
metro-react-native-babel-preset". Choice: the tree stays faithful to the
original app (a user who installs it themselves gets the original toolchain),
and only the check is redirected: Metro's `transformer.babelTransformerPath`
points at `offline-babel-transformer.cjs`, which runs the installed
`@react-native/metro-babel-transformer` with an empty `projectRoot`, so the
tree's own `babel.config.js` is ignored and the installed
`@react-native/babel-preset` is used. No file in the tree is written or
changed, and there is no CLI flag. Rejected: pinning a second toolchain per RN
minor (heavy, more dependencies, more upkeep). Proof: the RN 0.72 template
exports and bundles offline (`tests/gate/export/build.test.ts`, sweep tier).
Limit: this proves the tree's sources transform and resolve, not that the
original toolchain would; that is a property of the original app's own pins.

### 4.7 Prelude polyfills: the bundle's own, carried as decompiled code

Problem: Metro runs polyfills before any `__d`: its own require polyfill, the
RN defaults (console, error-guard, and Object.es7 before RN 0.70), and
whatever the app's toolchain added through `serializer.getPolyfills`. Expo adds
more (its `$$require_external` shim and a web-streams polyfill that defines
`globalThis.ReadableStream`). The export's `metro.config.js` used the plain RN
defaults, so those extras never ran. Corpus app a11 booted DIVERGENT (1222 vs
1220 factories): with no `ReadableStream`, axios took another fetch branch and
the AbortController polyfill module never loaded. Choice: `splitProject`
reads the global function up to the first `__d` reference and lists every
closure it creates and calls there (`scanPreludePolyfills`, `src/deps/dscan.ts`).
Metro's require polyfill and the RN defaults are recognised by their strings
(`__r`+`__d`, `nativeLoggingHook`, `ErrorUtils`, `Object.entries called on
non-object`); Metro and RN add those itself. Each remaining one is written as
`src/_hbc/polyfills/fn<N>.js`: the decompiled function with its runtime
helpers inline, called with Metro's polyfill `global`. `metro.config.js` then
sets `serializer.getPolyfills` to the defaults plus those files, in the
original order. A tree with no extras keeps the plain config. Rejected:
finding the matching Expo version and installing its polyfills. That depends
on version resolution, which can be wrong (a11 resolved RN 0.78.3 for an RN
0.81.5 build). It needs `expo` installed, and it still misses a polyfill that
the app added itself. The decompiled code is what the bundle actually ran.
Proof: `tests/gate/export/prelude-polyfills.test.ts`.

## 5. Library substitution — real imports where the evidence supports one

### 5.1 The granularity problem, stated honestly

`DepsReport.moduleOwnership` names the **package** that owns a module
(`{localModuleId, package, version}`). It does not name the **file within that
package** — the signature DB stores per-module bytecode hashes, not source
paths (spec 15's schema has no module sub-path column). So "module 72 is
`@babel/runtime`" cannot be turned into `require("@babel/runtime/helpers/
interopRequireDefault")` by lookup: the sub-path is simply not known.

Substitution is therefore **defined on the package boundary, not on the
module**, and refuses whenever the boundary is ambiguous.

### 5.2 The rule

Let `own(P)` be the module ids `moduleOwnership` attributes to package `P`.
Over `index/modules.json`'s `DepEdge` graph, let the **boundary targets**
`B(P) = { v in own(P) : some edge u -> v with u not in own(P) }`.

Package `P` is substituted iff ALL of:

- **S1** `P` is in `confirmedDeps` with `confidence >= 0.8` (the threshold;
  `--substitute none` disables substitution entirely).
- **S2** `|B(P)| === 1` — the app enters `P` at exactly one module, so that
  module is `P`'s public root and `require("P")` is a faithful replacement for
  every edge into it.
- **S3** `own(P)` is closed: no edge from inside `own(P)` leaves to a module
  outside `own(P)` that is not itself owned by a substituted package. (A
  library reaching back into app code is a bundler artefact we must not drop.)
- **S4** `P` is not `react-native` or `react` when the bundle's own RN version
  is unknown — substituting the framework on a guessed version is the one
  substitution that can silently change everything.

`own(P)`'s **membership** is never gated on `moduleOwnership`'s
`ambiguousOwnerHash` flag (`src/deps/match.ts`/`src/deps/report.ts` — true
when a module's owning factory hash is claimed by more than one distinct
PACKAGE NAME, any version of the same package counting as one name). An
EXACT factory-hash collision means the two candidates' bytes are
byte-identical, so deleting an ambiguous module that is not in `B(P)` (an
**interior** module — nothing outside `own(P)` ever references it directly,
by this section's own definition of boundary) changes nothing observable no
matter which claimant truly wrote it: it is safe to delete alongside the
rest of `P`. The only place a wrong pick is real is **S2's own boundary
module**: if the single module `B(P)` names is itself ambiguous, picking `P`
for it is not safe evidence, because a wrong pick there misdirects
`require(P)` itself. So the actual rule is: **S2 additionally fails if its
sole boundary module carries `ambiguousOwnerHash`** — `P` is left fully
vendored (nothing deleted, nothing redirected) rather than substituted on a
coin-flip pick of what its public root even is. Every module of `own(P)`
that carries `ambiguousOwnerHash` — boundary or interior, and regardless of
whether `P` goes on to substitute or refuses for some unrelated S1/S2/S3/S4
reason — is reported as one `unresolved` row, kind `ambiguous-owner`, purely
for transparency; only a boundary hit actually blocks substitution.
(Two earlier landings tried gating all of `own(P)`'s membership on this
flag: one reused `scorePackage`'s own `AMBIGUOUS_OWNER_THRESHOLD`, calibrated
for aggregate package-level scoring, and measured it never fire in practice;
the other excluded every ambiguous module regardless of boundary/interior
and measured it flag 525 of 1033 modules on the held-out
react-navigation-example app — mostly real, correctly-attributed
`@react-navigation/*` code whose fingerprint collision with a sibling
package is dependency-fingerprint contamination during signature harvest
(`tools/pkgsig/filter-unsubtracted.mjs`'s documented failure mode: a
package's harvested signature legitimately contains its own dependencies'
code too), not evidence the module itself is unsafe to delete. See
docs/DEPS.md's consumer-audit row for the full measurement, including the
one real, earned refusal this rule still produces on that fixture
(`react-native-gesture-handler`'s sole module is a generic Babel/
regenerator-runtime helper, also its own boundary, genuinely shared with
three unrelated packages).

When `P` substitutes:

- every edge `u -> v` with `v in B(P)` has its specifier rewritten from a
  relative path to the bare package name `"P"`;
- every file in `own(P)` is **deleted from the tree**;
- the body-level call is rewritten by edge kind (§7.1): an **eager** edge
  becomes a hoisted `var _P = require("P");` at the top of `u` with the call
  site reading `_P`; a **lazy** edge becomes an inline `require("P")` at the
  call site, preserving the deferral the original had;
- one `substitutions` manifest row records package, version, confidence,
  boundary module id, every replaced module id, and the number of rewritten
  edges.

When `P` does not substitute, **nothing happens**: its modules stay vendored
under `src/_vendor/<pkg>/`, the tree still builds, and one `unresolved` row
records the reason (`multi-entry-package` with `|B(P)|`, `low-confidence` with
the score, `not-closed`, or `framework-version-unknown`). `P` still appears in
`package.json` `dependencies` if it is confirmed — an installed-but-unused
dependency is harmless and keeps the dependency list honest about what the app
was built against.

A `multi-entry-package` row's detail lists the boundary module ids
(`react-native: 11 boundary module(s) [1, 3, 11, ...]`), not only the count.
**Known refusal: react-native on `rn-template-0.72`** (measured 2026-12-14,
reviewed correct). The 13 boundary modules are: the public root (1); three
small modules the deps report attributes to react-native but that are really
`@babel/runtime`'s interopRequireDefault (3) and the `react` /
`react/jsx-runtime` re-export shims (152, 192), which signature-harvest
contamination folds into react-native's signature; and nine react-native
internals (StyleSheet, Text, View, Platform, ImageBackground,
TouchableOpacity, useColorScheme, openURLInBrowser, the AssetRegistry
re-export) that are entered only from the template's
`react-native/Libraries/NewAppScreen` modules. NewAppScreen is RN code
imported through a non-public deep path, and nothing attributes it to
react-native, so it is vendored as `_anon`/app code. Substituting
`require("react-native")` here would hand those vendored deep-path modules a
second, vendored copy of RN's internals next to the installed package. With
perfect attribution S2 still refuses, because the app enters at `react-native`
and at `react-native/Libraries/NewAppScreen`, and the sub-path is unknown
(§5.1). So the refusal is correct. An app that imports only `react-native`
would still refuse while the contamination rows (3, 152, 192) remain; that is
a deps-attribution accuracy item, not a substitution-rule bug.
**Update (embedded-package reattribution, docs/DEPS.md, 2026-12-14):** 152,
153, 192 and 193 are now attributed to `react`, so react-native refuses with
11 boundary modules `[1, 3, 11, 155, 195, 232, 264, 358, 413, 429, 431]`, and
`react` gets its own refusal `react: 2 boundary module(s) [152, 192]` (the
app enters react at `react` and `react/jsx-runtime`). Module 3 stays with
react-native: the DB has no `@babel/runtime` signature, so there is no
evidence to move it to; an app importing only `react-native` still refuses
on it until one exists.

### 5.3 Why this is safe to get wrong

Substitution is the only stage that can change behaviour, so it is the only
stage with an escape hatch: `--substitute none` produces a tree that is
byte-for-byte the vendored tree, and the acceptance tests (§9) assert that the
`none` tree and the `safe` tree contain the same module id set modulo the
manifest's `replacedModules` — i.e. nothing is ever lost, only replaced.

## 6. `EXPORT.json` — the manifest

Written at the tree root. `hbc2js-export/1`.

```json
{
  "schema": "hbc2js-export/1",
  "producer": { "hbc2js": "<pkg version>", "git": "<sha|null>", "ts": "<iso>",
                "options": { "tier": "passes", "substitute": "safe", "names": null } },
  "source": { "bundleSha256": "...", "bytes": 1234567, "hbcVersion": 96,
              "moduleCount": 435, "entryModule": 434 },
  "app": { "name": "HelloHermes072", "nameSource": "registerComponent" },
  "reactNative": { "version": "0.72.17", "source": "deps-confirmed",
                   "consistentWithHbc": true, "expectedRange": "RN 0.72.x-0.87.x" },
  "dependencies": { "react-native": { "version": "0.72.17", "kind": "dependency",
                                      "source": "deps-confirmed", "confidence": 0.94 } },
  "modules": [
    { "id": 434, "path": "src/index.js", "bucket": "app", "tier": "passes",
      "tierDowngradeReason": null, "rendersJsx": true, "owner": null,
      "eagerDeps": 3, "lazyDeps": 0 }
  ],
  "substitutions": [
    { "package": "react", "version": "18.2.0", "confidence": 0.91,
      "boundaryModule": 5, "replacedModules": [5, 6, 7], "edgesRewritten": 41,
      "forms": { "eager": 40, "lazy": 1 } }
  ],
  "unresolved": [
    { "kind": "multi-entry-package", "package": "@babel/runtime",
      "moduleIds": [72, 241], "detail": "3 boundary modules; sub-path unknown" }
  ],
  "counts": { "modules": 435, "app": 250, "vendor": 180, "unclassified": 5,
              "substitutedPackages": 1, "substitutedModules": 3,
              "tiers": { "passes": 430, "flat": 5, "jsx": 0, "stub": 0 },
              "unresolved": 4 },
  "leftOut": ["android/", "ios/", "assets", "lockfile", "typescript", "sourcemaps"]
}
```

**The coverage invariant (asserted in §9).** Every module id in `MODULES.json`
appears **exactly once** across `modules[].id` and the union of
`substitutions[].replacedModules`, and those two sets are disjoint. Nothing is
dropped, nothing is counted twice. `unresolved[].kind` is a closed set:
`multi-entry-package`, `low-confidence`, `not-closed`,
`framework-version-unknown`, `guessed-not-installed`, `anonymous-library`,
`unclassified-module`, `no-readable-render`, `no-entry-module`,
`entry-module-path-unknown`, `asset-bytes-missing`, `native-module`,
`ambiguous-owner`, `syntax-check-failed` (§ safety net below),
`function-isolated` (one function could not be decompiled -- an internal
invariant failed -- and was written as a throwing stub; the export goes on),
`passes-skipped` (one function's AST passes were stopped by the per-function
work budget, `W_PASS_BUDGET`; the function is correct but not fully
rewritten -- e.g. a 42k-statement straight-line icon-registry factory).

## 7. What the upstream index work is actually used for

### 7.1 Eager vs lazy edges (lane item 5, spec 10 §2.6 `DepEdge`)

Three uses, all real, none decorative:

1. **Substitution call form** (§5.2): eager -> hoisted `var _P = require("P")`,
   lazy -> inline `require("P")` at the call site. This is what keeps a
   deliberately deferred import deferred after substitution; collapsing both to
   a hoisted require would change startup work.
2. **Boot-reachability reporting**: the eager-only transitive closure from the
   entry module is the set of modules that run at startup. The manifest's
   `counts` carries its size; a later spec can use it for code splitting.
3. Manifest `modules[].eagerDeps`/`lazyDeps` per module, so the tree is
   auditable without re-running the index.

Edges with `site: null` are treated as eager (spec 10 §2.6's own safe default).

### 7.2 `rendersJsx` (lane item 1)

1. It selects the `jsx` render tier: under `--tier jsx`, exactly the modules
   tagged `rendersJsx` are rendered through the `jsx-recover` rung and the rest
   through `passes`; running jsx-recover on a module that renders no JSX is
   wasted work. Under the default `--tier passes` no module gets it.
2. It feeds spec 08 §3.4's component/util routing (`src/components/` vs a flat
   `src/` file) rather than the name grep the pack's Gotchas warn against.
3. It is copied into `modules[].rendersJsx`, so the manifest answers "which
   files are UI" without a second analysis.

**D20 note.** D20 says JSX output is not runnable JS and the faithfulness
guards are off for it. That rationale is about *hbc2js's own harness*, which
runs emitted files under plain Node. An export tree is compiled by
`@react-native/babel-preset`, which compiles JSX — so JSX files are buildable
*here*. The default tier is nevertheless `passes`, and `--tier jsx` is opt-in
and recorded per module in the manifest, because the guard that would catch a
jsx-recover bug does not run.

### 7.3 Modules with no readable render

`renderModuleReadable` can fail (structurer bailout, budget, a pathological
function). The tree must still be complete, so every module goes through a
**fallback ladder**, and every downgrade is recorded:

| step | source | manifest `tier` |
|---|---|---|
| 1 | `renderModuleReadable` at the requested tier | `jsx` / `passes` |
| 2 | the flat `--split` text for that module (already in hand; no passes) | `flat` + `tierDowngradeReason` |
| 3 | split's own empty-factory stub for an unreachable factory | `stub` + an `unresolved` row |

**Syntax safety net.** Every module file is parsed (`@babel/parser`, JSX on;
`src/export/syntax-check.ts`) before it is written. A step-1 render that does
not parse drops to step 2; a step-2 text that does not parse is replaced by a
throwing stub (`stub`). Either way the module's `tierDowngradeReason` names
the parse error and an `unresolved` row of kind `syntax-check-failed` is
added, so export never writes invalid JavaScript.

A module is never omitted and never left as a dangling id. Each file's header
comment names its tier, so the tier is visible in the tree as well as the
manifest (the rule lane item 4 set for `readable/module_N.js`).

### 7.4 No free identifiers (self-containment)

Every exported module file must declare every name it reads, apart from
host globals the original app itself reads (`typeof define`, `reportError`,
`requestIdleCallback`, … — the source's own guarded global reads). The
in-pipeline guard is EM-01 (`src/emit/scope-check.ts`), which walks every
expression kind and replaces a function that would leak a name with a
throwing stub plus `W_UNBOUND_ISOLATED`; it runs on the AST, so it is only as
good as its walk -- the bench of 2026-11-24 (Ignite 11.5.0) found two leaks
it could not see (a register inside a computed object key held only as a
string, and `r?.x` reads EM-01 did not walk). The external audit is
`node tools/export-check/free-idents.mjs <export-dir> --verbose`
(@babel/parser + scope analysis; dev-only, since the package has no runtime
dependencies, which is why it is not an `EXPORT.json` self-check); the gate
runs it on `tests/fixtures/export-scope/` (`tests/gate/export/
free-identifiers.test.ts`). On the Ignite export it reports 0 decompiler
leaks and 18 original-source host-global reads in 15 files.

## 8. Explicitly out of scope

Listed here so nobody reads an omission as an oversight; each is also in the
manifest's `leftOut`.

- **Booting.** Running the exported app on a device or emulator. The bundle
  builds; whether it boots is spec 33 (headless boot proof).
- **The native host projects** `android/` and `ios/`. The user supplies them
  (`npx react-native init` at the pinned version, then copy this tree over its
  JS half). Reconstructing them is spec 27's territory.
- **Assets.** A `.hbc` contains the `AssetRegistry.registerAsset({...})`
  metadata modules but not one byte of any image or font. The export therefore
  *builds* (those modules are plain JS) and, at boot, shows missing images. One
  `asset-bytes-missing` unresolved row per registered asset. Extracting assets
  from an APK is native-side work.
- **TypeScript, source maps, ESLint/Prettier config, Jest config, Flow.**
- **Symbol-level exports/imports.** Edges stay id-level and CJS; no ESM
  rewriting, no named-export recovery (spec 10 §6 says the index does not have
  it either).
- **Tree shaking, code splitting, dead-module pruning.** The eager closure
  (§7.1) is reported, not acted on.
- **Native modules.** A first-party native module's JS seam is exported as
  ordinary app code that calls `NativeModules.X`; the native half does not
  exist and the call fails at boot, not at build. One `native-module`
  unresolved row each, from `index/native.jsonl`.
- **The LLM naming layer.** `--names <overlay>` is applied when given; export
  never invokes a model.

## 9. Acceptance tests

Shipped with this spec, under `tests/gate/export/`. Each file guards itself
with `const IMPLEMENTED = existsSync(<repo>/src/export/index.ts)` and passes
`{ skip: !IMPLEMENTED }` — so they are skipped-by-design today and become live
the moment the export implementation lands, with no test-count churn. All of them run on
`rn-template-0.72` (committed, small); the held-out
`react-navigation-example-0.85.3` case is sweep-gated (`HBC2JS_TIER=sweep`).

| file | asserts |
|---|---|
| `tree-layout.test.ts` | the §3 tree exists on rn-template: `package.json`, `app.json`, `babel.config.js`, `metro.config.js`, `index.js`, `src/`, `EXPORT.json`; **no `node_modules/` directory is written** (§3.1); `node --check` passes on every emitted `.js` at the default tier; `index.js` boots the registry before the entry; `app.json`'s `name` is the same string the tree registers. |
| `manifest.test.ts` | `EXPORT.json` is `hbc2js-export/1` with every §6 field; the **coverage invariant** (every `MODULES.json` id exactly once across `modules[]` and `substitutions[].replacedModules`, the two disjoint); every `unresolved[].kind` is in the closed set; `counts` agree with the arrays they summarise; every `modules[].path` exists on disk and every `modules[].tier` is one of the four. |
| `substitutions.test.ts` | every `substitutions[].package` is a key of `package.json`'s `dependencies` AND appears in the deps report's `confirmedDeps` at `confidence >= 0.8`; every bare (non-relative) `require()` specifier in every emitted file names a package in `dependencies` or `devDependencies`; every relative specifier resolves to a file that exists; `--substitute none` and `--substitute safe` yield the same module id set modulo `replacedModules` (§5.3). |

Not a gate test, because it needs the network and minutes: `tools/e2e/
export-build.mjs` runs the §0 finish line (`npm install` with a warm cache,
then `npx react-native bundle`) against a freshly exported held-out app and
prints the bundle size. It is run by hand and not asserted in the gate.

## 10. Implementation plan

Three worker-sized items. Each ends with a tree that builds; none of them is
allowed to leave the tree in a state where a later item is required for it to
build.

- **6a — the buildable vendored tree.** §2 CLI, §3 layout, §4 boilerplate and
  registry. No manifest beyond a stub, no substitution (`--substitute none` is
  the only behaviour). Unskips `tree-layout.test.ts`. Delivers the §0 finish
  line for the vendored case.
- **6b — the manifest and the render tiers.** §6 `EXPORT.json` in full, §7.2
  tier selection, §7.3 fallback ladder. Unskips `manifest.test.ts`.
- **6c — substitution.** §5 boundary analysis, edge rewriting, the
  `substitutions`/`unresolved` rows. Unskips `substitutions.test.ts`; re-runs
  the finish-line tool with `--substitute safe`.

## 11. Open questions

| row | question |
|---|---|
| P-68 | Is "`npm install` + `npx react-native bundle` succeed" the right finish line, or does this spec own booting too? |
| P-69 | Offline install: commit a lockfile / a vendored npm cache (repo size), or keep the install check out of the gate in `tools/e2e/`? |
| P-70 | Where does `TOOLCHAIN_FOR_RN` come from and who maintains it? The build toolchain's versions are not in the bundle. |
| P-71 | Is `--substitute safe` the right default, and is the single-boundary-module rule (S2) too strict for packages like `@babel/runtime` and `lodash` that are legitimately entered at many sub-paths? |
| P-72 | Does spec 08 keep emitting `node_modules/`, with export re-rooting it (this spec), or should segregate gain a `--vendor-dir` so there is one layout? |
| P-73 | May `--tier jsx` become the default for `rendersJsx` modules, given babel compiles JSX in an export tree and D20's "not runnable JS" rationale is about hbc2js's own Node-based guards? |
| P-74 | Assets: accept "builds, boots with missing images", or add an APK-side asset extraction step so the exported tree is visually complete? |

## 12. Performance and memory (2026-11-24)

- **One emit layout per analysis.** `emitModule`'s whole-bundle closure-placement layout (`buildEmitLayout` in `src/emit/index.ts`) depends only on the analysis and is cached per analysis, so the per-module scoped renders (§4) no longer recompute it per module (it was quadratic in the bundle).
- **Render pool.** Rung 1 (§7.3) runs on worker threads (`src/export/render-pool.ts`, `render-worker.ts`). Each worker parses the bundle and takes the main thread's env graph and emit layout (v8-serialized once into a `SharedArrayBuffer`, `analyseModule`'s `preset.envGraph`), drops the eager whole-module decode (`preset.releaseDecoded`), and renders modules handed out largest first. Outcomes are keyed by module id and consumed in module order, so the tree is byte-identical for every worker count (`tests/gate/export/export-workers.test.ts`). `HBC2JS_RENDER_TRACE=1` prints one line per batch (modules, cost, ms, heap).
- **Worker count and memory.** `HBC2JS_WORKERS` (or `ExportOptions.workers`) is used as given. Otherwise: 1 below 8000 functions, else up to `cpus - 2` (at most 12) within a memory budget of half of RAM less the main thread's RSS, measured after the main thread hands the shared state over, drops its per-function decode/CFG caches (`ModuleAnalysis.releaseCaches`) and collects. The starting count uses a per-byte guess (100 bytes per bundle byte per worker); after that every reply carries the worker's heap, and the pool retires a worker between batches while the sum is over budget and starts one more while another of the largest seen still fits. The budget is live, not fixed at the plan (`liveBudget`): the main thread keeps returning the split phase's memory for minutes into rendering (the largest corpus bundle: 8.3 GB RSS at plan, about 1.5 GB by the end), so the budget is credited with the larger of two lower bounds on that release -- the main isolate's heap given back since the plan, and how far the process RSS has dropped under where it stood when the pool started (workers only add to RSS, so that drop is main's) -- and the growth test adds the same credit back to the RSS growth so the release is not counted twice. `HBC2JS_RENDER_TRACE=1` prints both on every pool decision. Each worker's old generation is bounded to its share of the budget (512 MB to 1 GB, but never under 120 bytes per bundle byte, below which a big bundle's large modules run out of heap and are redone; `HBC2JS_WORKER_HEAP_MB` overrides), and no more workers run than fit the budget at bound plus native overhead each: a worker's live heap after a GC is small (15.5k-function app: under 500 MB) and the unbounded RSS was uncollected garbage. A batch that runs a bounded worker out of heap is redone on an unbounded one. Workers drop their per-function caches once their live heap passes 384 MB.
- **Output lock.** `hbc2js export` takes `<out>.hbc2js.lock` (next to the tree, never in it) for the run; a second export into the same `--out` fails at once naming the holder's pid, and a lock whose pid is gone is taken over.
- **Deps alongside the split.** With more than one thread available, the offline deps stage runs on a worker (`src/export/deps-worker.ts`) while the main thread splits. Its progress lines come from the worker and are timed from the worker's start.
- **Heap bound.** `hbc2js export` re-runs itself once with `--max-old-space-size` set to 250 bytes per bundle byte, capped at 75% of RAM, when that is more than the current limit (`src/util/heap-reexec.ts`). It does not do this when the user already set a limit in the node flags or `NODE_OPTIONS`. `HBC2JS_HEAP_REEXEC=0` turns it off.
- **Large modules at function granularity.** With more than one worker, a module whose flat text is at least 200 000 characters (`HBC2JS_SPLIT_MIN_COST`) is not one job. The main thread probes its scoped render (`emitModule`'s `subtrees.descend`): it walks the nesting the render would take, entering only functions whose nested bytecode (`nestedBytecodeSizes`) is over the module's total / (4 x workers) and at least 2000 bytes (`HBC2JS_SPLIT_MIN_PART`), and records every other nested emission as a `SubtreeJob`: the function, its copy context (path, env remap, instance name, hosted copy names) and the set of functions being emitted around it. Each job is rendered on a worker (`subtrees.root`), which returns the subtree's AST and every side effect its emission had on the render's shared state (helpers used, diagnostics, stub count, emitted instances, settled copies, the active set after it), `v8.serialize`d and passed through the main thread unopened. Once all of a module's jobs are back, one worker assembles it: the ordinary scoped render, where a nested emission whose inputs equal a job's key (and whose instances were not emitted yet) splices that result in instead of emitting (`subtrees.results`); anything else is emitted in place, so a missing or failed job only costs time. Subtree jobs go out before whole modules, assemblies ahead of everything. The tree is byte-identical (`tests/gate/export/export-workers.test.ts`, lowered thresholds); `HBC2JS_RENDER_TRACE=1` prints one line per assembly (parts spliced, emitted in place).
- **Modules index only.** Export reads only `modulesIndex` from the index rows (factory function, `rendersJsx`, eager/lazy dependency edges), so it builds just that (`buildModulesIndexOnly`), not the function, string, native, range and points-to rows or the manifest (the native rows alone re-classified the bundle).
- **Env graph rounds.** The fixed point skips a function's run when nothing it read last time has changed since that run started: every shared fact a run reads is a key (a function's captured environment, a node's parent, an environment slot's held value), stamped by a clock on every change. Such a run would read the same values, redo only writes already in place and learn nothing, so the rounds' sequence of changes is exactly that of full rounds; `HBC2JS_ENVGRAPH_FULL_ROUNDS=1` runs every function every round, for checking (the whole `EnvGraph`, insertion orders included, compared equal on the four bench apps).
- **Pass hot spot.** `object-literal-arg`'s closure-slot match counted the uses of each of a function's hoisted `_fnN` declarations with its own whole-body walk; it now counts them all in one `identUsesMany` walk (same counts by construction). On a module factory with hundreds of hoisted closures that walk was most of the module's render.
- **Scoped rewrite checks** (`src/passes/scoped-check.ts`). `generator-shape`'s check (section 3.4, obligation 5) printed and compiled the whole function body (`parses`) and walked it twice (`freeNames`) for every generator it recovered; on a module factory holding hundreds of generators that was quadratic (one 15 MB module: about 95 s of a 140 s render). The rewrite replaces exactly one top-level statement `stub` by `got` (the check already rejects anything else), and the check now answers both questions from facts cached per statement object, in time proportional to the replaced statement. *Free names*: `freeNames(list)` is the set of names some statement uses minus the names any statement binds, so per-name statement counts of "uses" and "binds" decide membership; a name free in `after` but not in `before` must be used by `got` or bound by `stub` (a name used only by the other statements and not free in `before` is bound by one of them or by `stub`, and only the second can stop), so only those names are tested. When one is found the whole-list order is recomputed to report the same first name. *Parse*: the body is a FunctionBody wrapped in a sloppy function with no parameters. It parses exactly when (i) every top-level statement parses on its own inside that wrapper behind the same directive prologue (the maximal leading run of directives, comments and literal expression statements, so the strictness is the same), (ii) their concatenation is the sequence of those statements (every printed statement ends in `;`, `}` or a line comment and no statement prints starting with `else`, `catch`, `finally` or `while`, so none extends its predecessor), and (iii) the only static-semantics rules that relate two top-level statements of a FunctionBody hold: no duplicate in LexicallyDeclaredNames (top-level `let`/`const`/`class`) and no name in both those and VarDeclaredNames (`var` at any block depth outside nested functions, top-level function declarations). Labels, `break`/`continue` targets, `super`, `new.target` and the parameter rules are all per statement here (a label's scope is its own statement; the wrapper has no parameters). The scoped check computes (i) per statement, cached, and (iii) from counts over over-approximated name sets; when everything holds it answers "parses", otherwise (a collision, a statement that fails alone, a `raw` statement, a rewrite at the prologue) it runs the original whole-list `parses`. So it can only answer "parses" where the whole check would, and every other answer is the whole check's own. `HBC2JS_SCOPED_CHECK=whole` runs the original check; `both` runs the two and throws on any disagreement (`tests/gate/passes/scoped-check.test.ts`: cross-statement cases, every generator rewrite in rn-template-0.72 and the generator/async constructs; the ig, nav and q7 bench exports agreed on every rewrite and stayed byte-identical).
- **Segregate's register trace** (`traceStmtMatches`, `src/split/segregate.ts`) finds `TRACE_STMT_RE`'s matches without a global `matchAll`. Every alternative begins with a word (`[A-Za-z_$][\w$]*` or `_e\d+_\d+`), optionally `.word`, then `\s*=`, and the word must end where its run of `[\w$]` characters ends (what follows it is not a word character). So a match can only start inside the region just before some `=`: the word run (or `run.run`) ending at the whitespace before it. Those regions hold no `=`, so they are disjoint and in order; trying a sticky copy of the regex at each position of each region, from the previous match's end, meets the leftmost match first and returns the same match, groups and order (`tests/gate/split/trace-stmt-scan.test.ts`: rn-template's whole decompiled text and 3000 random near-miss texts). About 6x faster than the global search.
- **Progress lines** end in `[+<phase>s, <total>s]`: the time since the previous line and since the command started.
- **Module-view facts once per analysis** (export-perf-1215). The pass hooks build a `ModuleView` per module render; its whole-bundle facts (babel-async slots, this-free slots, the closure-slot census) each decode every function, and they were held on the view, so every export module (and every function-level job) paid for them again: on a 72k-function bundle the render phase was modules x functions and ran for hours. They are now kept per analysis (`MODULE_FACTS` in `src/passes/tree.ts`), and `envSlotAccesses` looks slots up in an index instead of scanning the slot list. Guarded by decode counts, not wall time (`tests/gate/export/render-decodes-per-module.test.ts`).
- **Render checkpoint and resume** (export-perf-1215, `src/export/render-checkpoint.ts`). Each module's rung-1 outcome is written to `<out>.hbc2js-render/<key>/<moduleId>.json` (temp file + rename) the moment it is rendered, on the pool and the serial path. `<key>` hashes the bundle bytes, tier, module name, hbc2js version and the format; opening the checkpoint deletes every other key's directory. A rerun on the same input renders only the modules missing from it; the CLI removes the directory once the tree is written. The outcomes are the same values the render would produce, so a resumed tree is byte-identical to an uninterrupted one. Rejected: writing final module files into `--out` as they finish -- a module's file is finished only by the serial steps after rendering (rewrite, syntax check, fallback ladder), and a half-written `--out` would trip the non-empty check.
- **Render progress.** The render phase prints `rendering: <done>/<total> modules[, <n>/<m> function-level jobs]` at most every 10 s (`progressTick`, `HBC2JS_PROGRESS_INTERVAL_MS`), from a timer on the pool path so a slow start still shows.
