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
- `equiv --boot` observes the original through a wrapped `__d`; a webpack
  original has none, so the original side records no factories. The probe
  needs an original-side hook on the runtime's `factory.call(...)`.
- Measured on the Re.Pack-built corpus app (release-0.1.2 corpus): the
  original itself throws `repack react-native module was not found.` under
  spec 31's stub host (Re.Pack's native ScriptManager module is not stubbed),
  so `equiv --boot` is INCONCLUSIVE before either gap above is reached.
