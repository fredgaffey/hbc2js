# 36 — Exporting a Re.Pack/webpack Hermes bundle

**Status: IMPLEMENTED (export splitting + runtime shim; boot proof open).**
Acceptance tests: `tests/gate/export/webpack-export.test.ts`.

## Problem

`hbc2js export` splits a bundle by Metro's `__d(factory, id, deps)`. A
Re.Pack build (webpack or rspack) has no `__d`: its runtime IIFE builds an
integer-keyed object of factories `(module, exports, __webpack_require__)`
and calls `__webpack_require__(id)` for its startup modules. Spec 32's
scanner already finds those factories for `deps`, but only when the string
table names a `webpackChunk` global, and a single-bundle rspack build with
no chunk loading never does. So export wrote an empty tree with
`no-metro-modules` (0.1.2 corpus, a Re.Pack-built corpus app: 48,680
functions, 3,718 factories).

## Choice

1. **Detection.** Spec 32's gate also accepts a string table naming
   `__webpack_require__` (the runtime's own function name, kept by hermesc)
   or `__repack__`. Metro-first is unchanged, so no Metro inventory moves.
2. **Splitting.** `splitProject` takes the inventory's registrations as it
   does for Metro; one file per factory, same `__d(factory, id, deps)` tail.
   `SplitResult.bundleKind` says which module system the tree came from.
3. **Startup.** For a webpack bundle the startup ids are the numeric
   constants passed to plain (`this`-undefined) calls in the runtime IIFE
   and the non-factory closures it creates, in instruction order, limited to
   known module ids. The last one is the entry, as for Metro.
4. **Runtime.** The export registry runs in webpack mode: a factory is called
   as `factory.call(module.exports, module, module.exports, require)`, and
   `require` carries webpack's standard helpers (`r d n o t g m c p e nmd
   hmd amdO`), written from webpack's documented semantics. Module objects
   carry `id`, `loaded` and `exports`, like webpack's.

## Rejected alternative

*Exporting the original runtime IIFE verbatim* (decompile function 1 and keep
it as `src/_hbc/webpack-runtime.js`). It contains every factory inline, so
the tree would hold the whole app twice, and its helpers close over the
IIFE's environment, which a standalone file cannot recreate.

## Open (not reproduced)

- rspack inlines the **entry module body** into the runtime (a closure that
  reaches `__webpack_require__` through the IIFE environment, not a
  parameter). Only its `require` calls are kept, as startup ids; its own
  statements are not exported.
- Re.Pack's runtime state (`__webpack_require__.repack`, `self.__repack__`
  and `ScriptManager.init()` on module 58667-style startup exports) is not
  recreated beyond an empty `repack.shared` object.
- `equiv --boot` on a webpack export: EXPORT.json records
  `source.bundleKind: "webpack"`, and the original side then probes the
  runtime's `factory.call(module.exports, module, module.exports, req)`
  (a call whose `this` is `req.m[module.id]`) as that module's
  enter/exit/throw (#37603). Metro runs are unchanged.
- The Re.Pack-built corpus app's original threw `repack react-native module
  was not found.` because the native manifest missed `ScriptManager`
  (exported through a named-function default getter); now counted as a
  library spec module (#37605). After both fixes it stops at
  `Cannot read property 'BackgroundSync' of undefined` in the inlined entry
  closure (fn 48671). That is not a native lookup: Re.Pack's
  `guardedWebpackRequire` catches a factory throw, hands it to
  `ErrorUtils.reportFatalError` and returns `undefined`, so a later read of the
  module's exports fails. The swallowed throws were stub-host gaps, now
  closed for every app, not just this one: (#37611) the prebuilt v94/v96 VMs
  (classic Hermes, April 2024) have no Unicode property escapes, so
  `RegExp("[^\\p{Pat_Syn}\\p{Pat_WS}]", "u")` threw `Invalid escape`, while
  the engine an RN 0.82 app ships accepts it; a VM stand-in (only when the VM
  rejects `\p{..}`) retries such a pattern with each escape replaced by an
  explicit BMP class from Node's Unicode tables, for the properties the
  bundle names. (#37612) a bridge module's JSI `install()` (MMKV-style
  storage) now returns true and defines the manifest's `installGlobals`:
  names the bundle reads off a global alias and never defines anywhere.
  (#37613) a fatal reported through `ErrorUtils.reportFatalError` before
  boot ends is rethrown (a release build crashes on it), so a loader that
  swallows a factory throw can no longer hide it. `HBC2JS_BOOT_STACK=1` puts
  the stack on the boot-level error record. Two more closed after them:
  (#37615) react-native-device-info's sync getters read `RNDeviceInfo`
  constants (`appVersion`) and call string methods on them, so the manifest
  now carries its Android constants; (#37616) nitro-modules names its module
  in a register well before `getEnforcing(reg)`, which the manifest now folds
  back to the literal. The original then runs about 1,300 factories and
  stops at `JSON Parse error: Unexpected character: h` (module 84398; likely
  a storage getter on an install-time JSI global returning a host stub rather
  than an empty store's undefined, #37617). Verdict still INCONCLUSIVE.
- rspack never assigns `__webpack_require__.m` when nothing reads it, so the
  probe also accepts the call's own shape: receiver and second argument are
  `exports` of an `{ id, loaded, exports }` module object (#37610).
