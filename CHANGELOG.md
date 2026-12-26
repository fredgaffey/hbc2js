# Changelog

## 0.2.0 (2026-12-26)

### Added
- Machine contract 1 gains `find-string --json` (reply kind `strings`), and
  `--version --json` lists the supported reply kinds in `calls` (spec 34).
- `hbc2js download packages <app>` and `hbc2js download vm`: the one command that
  fetches files. `deps` reads local files only; `--online`, `--confirm`,
  `--confirm-cache` and `--confirm-jobs` now exit 2 and name the new command.
- `download packages` builds with the `metro-config` and CLI versions that match the
  app's React Native line, prints the builder's own error line for a skipped package,
  and exits 3 when no package could be built.
- AI features (`name llm-fill`, `readability agent`, `readability review
  --adversarial`, and name suggestions in `ui-server` and `mcp-server`) need
  `--ai`. Without it the two servers use the local `heuristic` backend.
- `runDeps` and `guessModules` are offline unless called with `offline: false`.
- `hbc2js privacy-report <app.apk|bundle> [--json] [--out f] [--all] [--no-deps]`:
  a one-command privacy/tracking check without a decompile (network endpoints by
  host with function, module and owning npm package; SDKs with evidence; device
  identifier APIs and identifier-near-endpoint flows; manifest permissions; the
  `decompile --fn N` commands that settle intent). Spec 37.
- `find-string` resolves object/array literal buffers: a string used only in a
  literal shows `literal-in=N` (JSON `bufferFns`), the function that builds it.
- `find-string` (findstr-r3-1214): strings used only in object/array literal
  buffers now resolve to the function that builds the literal (`use=array|key|value`,
  was `fns=-`); a 120-char preview around the match with its offset (`--full` for
  all); a triage tag per hit (`code-used` / `string-only` / `link-or-doc`); strings
  over 4096 chars collapsed (`--all`); a "not proof of a call" note with a
  `decompile --fn N` next step; the regex dialect in `--help`; the decode cached
  per bundle hash under `~/.cache/hbc2js/find-string` (`--no-cache`).
- `bin/hbc2js`: a checkout launcher, so `hbc2js ...` works with `<checkout>/bin` on PATH.
- `decompile --fn N` re-runs itself with a bigger heap when the scoped estimate
  needs one; `decompile --json -o <file>` writes the reply (error replies too)
  to the file and says so.
- `export` saves each module's render to `<out>.hbc2js-render/` as it finishes;
  an interrupted export rerun on the same input resumes from it. The render
  phase prints a `rendering: <done>/<total> modules` line at most every 10 s.
- CLI: `hbc2js help <command>` prints the same text as `<command> --help`.
  `export` without `--instrument=modules` prints a one-line hint that the tree
  is not boot-provable as written. `setup-vm` for v98/v99 installs hermesc only
  and says that `equiv --boot` needs `setup-vm 96`.
- `export` of a webpack bundle registers every factory, not only the ones a
  module id reaches.
- New pass `spread-rest-class` (48 registered passes): rest parameters on class
  methods, run right after `class-recover` (spec 17 section 10).

### Changed
- `decompile --fn N` (and `--json --fn|--module`) analyses only the function's
  closure family instead of the whole bundle: about 5 s and 0.5 GB RSS on a
  30 MB bundle, where it used to take 30 s to several minutes and 1.5 GB or more
  of heap. It prints a one-line family size first, is always lenient about
  environments (it no longer stops on `E_ENV_UNRESOLVED`), sizes its heap check
  for the scoped run, and an `-o` run that fails says that nothing was written.
  Output equals the whole-analysis slice, except where the global function's own
  environment is shared with closures outside the family (DECISIONS D25).
- `export` render phase: the pass hooks' whole-bundle facts are computed once
  per analysis instead of once per module (a 72k-function bundle's render ran
  for hours, decoding the whole bundle for every module).
- Boot equivalence: a VM run killed by the clock or a signal is retried once at
  three times the budget; if still killed, the result is INCONCLUSIVE with an
  `environment:` reason instead of a false DIVERGENT or stub-host gap.
- Decompiler recoveries: spread `super(...args)` calls (`super-call`), HBC 98+
  array-pattern defaults inside their abrupt-close `try` (`destructure`),
  case-constant temps that stay live in compare-chain switches
  (`switch-chain`), derived classes defined in helper functions and derived
  sites without members (`class-recover`), `fn-naming` no longer refuses a name
  declared only in an unrelated nested scope, and the `.prototype` read before
  a `new` is consumed so a recompile reads it once.
- `expr-rebuild` no longer folds into a loop test whose body redefines the
  register (do-while, fixture 550).

## 0.1.3 (2026-11-30)

Corpus results are in `docs/e2e/OSS-BENCHMARK.md`: the ten 0.1.2 apps plus a
thirteen-app extension (a11-a23). Every app there exports and parses; the
table records which boot EQUIVALENT, which are INCONCLUSIVE because the
original does not boot under the stub host, and the findings filed.

### Added
- HBC 90 parsing (pre-v91 debug-info shape). The machine contract's
  `hbcVersions` pin now lists 90.
- `export` splits and runs Re.Pack/webpack Hermes bundles (spec 36), not only
  Metro bundles; `equiv --boot` probes a webpack original's factories through
  `factory.call`, including rspack factories without `__webpack_require__.m`.
  `HBC2JS_BOOT_STACK` prints the boot error stack.
- `export` carries the bundle's own prelude polyfills (spec 29 section 4.7) as
  decompiled `src/_hbc/polyfills/fn<N>.js` files listed in `metro.config.js`.
- RN/Expo version resolution falls back to the bundle's exact react version
  when no RN constant survives; peer-linked siblings are raised to each
  other's peer floors; Expo SDK 56-58 tables.
- Boot stub host: stand-ins for Expo modules (register-hoisted lookups, sandbox
  directory constants), localization (en-US device locale), JSI globals a
  native package installs at startup (`install()`), Unicode property escapes
  and `PerformanceObserver` entry types. A fatal error reported during boot
  now ends the boot, and a timeout says it was a timeout (budget 10 s + 2 s
  per MB, `HBC2JS_BOOT_TIMEOUT_MS` overrides).
- Readability passes: switch-chain (compare-chain switches at stage B),
  try-tail (hoist a try's over-reaching tail), label-clean-late,
  web-dead-store (R19, spec 35), babel-async (Babel's `asyncToGenerator`
  helper recovered as `async function`, spec 34), call-shape-late.
- call-shape folds `Reflect.apply` over a closure proven never to read `this`
  (env slots across closure copies, and register callees loaded from them),
  and method reads split from their call; a late call-shape rerun after
  reg-split; private fields fold a comma-expression copy of the symbol;
  var-naming names more bindings (`typeof`, string concatenation, getter
  calls, loop-indexed elements, reserved properties); yield-loop treats
  `__pc`-guarded regions an arm cannot satisfy as transparent.
- `HBC2JS_PASS_TIMING=1` prints per-pass CPU time.
- Boot stub host: Reanimated 3's native part; unknown SCREAMING_CASE constants
  on a stub native module read `undefined`; a `Reflect.apply(...
  .requireNativeModule, this, ["X"])` lookup counts as evidence; Re.Pack
  fixes (JSI getters read empty, `== null`-throwing binds are required, the
  rspack entry closure is rendered and run last, `registerComponent` observed
  behind webpack ES getters and non-configurable AppRegistry namespaces).
- Extended passes: optional discarded calls fold to a bare `<chain>;`;
  destructuring recovers array holes, array rest (pc-tracked regions),
  captured-binding targets, next-method aliases and single-element patterns;
  reg-split precision (arm-aware kills, loop-header uses, inline IIFE bodies,
  complete undo); array-literal absorbs dead reused-register definitions and
  folds multi-statement element chains (spec 31 section 4a); literal-forms
  judges "after parses" in context; expr-rebuild skips checker-rejected
  candidates instead of abandoning the list, with new prefilter classes;
  spread-rest flattens nested spreads; yield/async family recovers more
  shapes (return-guarded finally, entry behind an outer label, one-nested
  function bodies).
- Spec 27 L3 receiver tracking (captured env slots, `requireNativeComponent`,
  webpack factories, `TurboModuleRegistry` anchors).
- Gate: a process-tree watchdog so a stage cannot hang; deb CI setup under
  `/tmp/hbc2js/ci`.

### Changed
- `hbc2js deps` makes no network request by default. The npm registry search
  fallback now needs `--online`; `--confirm` (the npm confirm stage) implies
  it, and `--offline` still turns both off. The `deps` machine contract is
  gate-tested offline (its import graph has no network-capable modules).
- Harness: a candidate starved past the wall clock is INCONCLUSIVE, not
  DIVERGENT; a real synchronous hang stays DIVERGENT.
- The new and widened readability passes cost CPU: pass time on the RN
  template bundle is about a quarter higher than at the start of this
  release cycle (measured with `HBC2JS_PASS_TIMING`; partly recovered by
  caching). Output is unchanged by the perf work.

### Faster
- `export` of the largest bundles no longer falls back to rendering on the
  main thread: the pool decision is made after the split releases its
  caches, and the pool grows by measured memory rather than the per-worker
  heap ceiling. Expensify (45 MB of bytecode): about 45-55 min -> 16-20 min
  on a 32-core Linux box, 13.5 min on a 10-core 32 GB Mac; output
  byte-identical. The pool also credits memory released since the plan, and
  render traces record each pool decision.

### Fixed (miscompiles found by sweeps, each with a fixture and gate test)
- reg-split: registers inside a computed object-literal key are renamed with
  the rest of the web (the key read the register's earlier value).
- Destructure: an element register redefined only on a conditional path (an
  `if` arm, loop, `try` or `switch` case) is still live after the pattern
  (#37732).
- expr-rebuild: a store read after a non-abrupt `catch` is exception-live
  (found by the app fuzzer).
- var-naming never picks `Infinity`, `NaN`, `undefined`, `arguments`, `eval`
  or `globalThis` as a binding name (a shadowing `let Infinity` caused a TDZ
  error; found by the app fuzzer).
- Liveness audit: spread-rest, the dead-store rungs, optional-chain,
  method-read, object-literal-arg, global-access and private-fields no longer
  treat a write inside a nested construct or a `try` as a kill; their checkers
  re-check the same obligation (shared `liveOnEntry` / exception-live
  helpers). Every pass's expression walker visits all child fields (computed
  keys included) through one canonical `exprChildren`.
- Destructure: a header-committed stage register read after the unit; the rest
  loop's step register; a hole after a reconstructed IIFE; dead-after-run
  proofs now see the enclosing continuation.
- expr-rebuild no longer deletes a store that an enclosing handler or
  finalizer reads (exception-live).
- reg-split switch-arm splits; a generator that spills an environment handle
  as a value now writes it (skipped when the create's own handle never
  reaches a spill).
- Folded `this`-slot copies and for-of close copies are no longer printed; a
  write to a swallowed sentinel is kept.
- Optional chains: a base value read again after the chain keeps its
  assignment; a tail `break L` is dropped only when it ends L's own body.
- A `catch` with no binding no longer prints a dead `rX = __exc` copy.
- The sweep checker no longer flags names the bytecode reads on the global
  object as FREE.
- Corpus app Bangumi (React Native 0.66) now exports, bundles and boots
  EQUIVALENT: pre-0.70 apps get the Metro line their React Native ships with,
  `@babel/runtime` for the legacy preset, a stand-in for startup JSI globals
  such as reanimated 2's `__reanimatedModuleProxy`, and an offline bundle step
  that works before React Native 0.73 and writes old Metro's `console.log` to
  stderr, so `--json` stdout stays clean.
- The app fuzzer's `finallyReturn` generator keeps its parameter live in the
  catch (test generator only).

## 0.1.2 (2026-11-25)

Measured against real, unseen open-source apps for the first time: ten
F-Droid release builds (with their exact source commits) plus Ignite and
BlueWallet. An app counts as passing when its shipped `.hbc` exports,
`npm install`s, bundles with Metro and boots under `hbc2js equiv --boot`
with the same observable behaviour as the original bytecode (EQUIVALENT).
See `docs/e2e/OSS-BENCHMARK.md` for the table.

### Decompiler correctness (each with a minimal fixture and a gate test)
- `finally` copies that clobbered a live register (finally-dedup R-FD9).
- Per-iteration closures when the loop variable is written in the body.
- Object spread dropping a register load; destructuring defaults reading a
  later `let`; default-parameter temporaries leaking to globals.
- Dead stores removed past a `finally` or a `break` that leaves the list.
- `catch (e) { x = e }` losing its binding when the catch register is read
  after the handler.
- Private class field initialisers hoisted out of the constructor while
  reading constructor locals.
- `break` to a label dropped by the for-of pass after a no-return call
  (bytecode 98/99).
- Closures shared by several functions (orphans) now declared in every module
  file that names them; closures inlined into another scope read the
  original environment through its runtime view; self-nesting closure copies
  (zustand) become factories by an exact lexical rule.
- Generator dead `catch` blocks no longer abort the CFG (bytecode 84–96).
- Deep nests of guarded `try` blocks print as one `try` with an else-if
  chain (Hermes' optimiser ran out of memory compiling the old shape).

### Export
- Every file is parsed before it is written; one failing function is
  isolated (`EXPORT.json` `unresolved`) instead of aborting the export.
- Module loaders call factories plainly (a sloppy factory's `this` is the
  global object, as under Metro).
- `package.json`: no fake Expo packages from optional-peer probes; Expo SDK
  and React Native compatibility tables for pins; `react`/`react-native`
  resolved jointly so the tree installs; React Native CLI and Metro devDeps
  per React Native minor.
- A per-function pass work budget (`W_PASS_BUDGET`) keeps pathological
  functions from hanging an export.
- Faster: function-granularity rendering of giant modules, a linear scoped
  rewrite check, index-only rows, change-tracked environment-graph rounds.
- Bundles with no Metro registrations are reported (`no-metro-modules`).
- React Native version read from the app's own bundled `package.json`
  (exact `dependencies` pin) when the bundle carries it.
- Peer-range pins: a newer wildcard (`*`) peer segment reached by the end of
  the React Native line now wins over an older specific range (a 2019
  `react-native-safe-area-context` 0.6.2 had been pinned beside RN 0.78).

### Boot check (`equiv --boot`)
- Stub-host stand-ins for Expo modules, AsyncStorage, native constants,
  `TextEncoder`; private fields lowered for VMs that lack classes.
- `hbc2js setup-vm 96` fetches a checksum-pinned Hermes VM; clear messages
  for versions with no prebuilt VM; `hbc2js help boot`.
- Reports why a VM left no trace (signal, out-of-memory, timeout); a VM
  memory cap (`HBC2JS_BOOT_VM_MEMORY_MB`); the harness sizes its own heap.
- Works from an npm install: Metro and the babel transformer come from the
  export tree's own `node_modules` (run `npm install` there first; the
  message says so), relative paths are accepted, and the bundle form lowers
  private fields with the Babel found above the bundle.

### Tooling
- `tools/torture/`: a generated app with exact per-function checksums
  (`--hard` for decompiler-hostile shapes; 1k–100k functions).
- `tools/app-fuzz/`: a coverage-guided fuzzer with the Hermes VM as truth.
- `tools/sweep/`: whole-app static checks and module-factory differentials.
- `tools/findings.mjs`: one findings database for all of the above.

## 0.1.1

- Evidence labels (`--evidence`) on the machine contract and MCP results.
- npm package ships the skill and agent help; `setup-vm`; runtime
  dependencies fixed; progress output for `export`/`deps`.
- Export: no free identifiers from optional chains or computed keys; correct
  React Native/React/Expo versions from the bundle; 7–17× faster.
- Test infrastructure: per-test timeouts, `tools/wt-new.sh`,
  `npm run test:affected`.

## 0.1.0

First npm release.
