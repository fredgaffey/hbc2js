# Architecture decisions

Numbered; never delete, mark superseded instead.

## D1 — Language: TypeScript on Node
Output is JS and the harness executes JS, so a TS toolchain removes a subprocess boundary. Python was considered and rejected for that reason. hermes-dec (Python, pip-installed) remains available as an external oracle.

## D2 — Semantic equivalence is defined by a trace, run in a sandbox
Fixtures call nondeterministic/host APIs (`Math.random`, `Date.now`, `print`, `alert`, `window`). The harness runs both original and decompiled JS in a `node:vm` context with:
- stubbed `print`/`alert`/`window`/`console.*` that append to an ordered trace
- seeded `Math.random`, frozen `Date.now`
- captured thrown errors (message + constructor name), promise settlements, and generator sequences
Equivalence = identical trace. The trace format lives in `docs/TESTING.md` once the harness exists.

## D3 — Round-trip recompilation is the scalable correctness oracle
Real RN bundles cannot execute in Node. For them, correctness is checked by: decompile → recompile with `hermesc` → disassemble both → structural diff (normalising register/label names). Supplemented by diffing our disassembler against hermes-dec's. Execution-trace tests (D2) apply only to pure-JS fixtures.

## D4 — Licensing policy
hermes-dec is AGPL: read its output, never its code. Hermes itself is MIT: opcode/operand definitions may be derived from it. Test corpus apps must be MIT/Apache/BSD/ISC; licence recorded per fixture.

## D5 — Model choice
Which model implements a component is a contributor decision, not a project rule.

## D6 — Irreducible control flow falls back to `for(;) switch(ip)` (from SPEC)
Guaranteed-correct emulation; structure recovery is applied wherever it is provably safe.

## D7 — Structurer core: Ramsey (ICFP'22) recursive CFG→structured translation; supersedes D6
Total algorithm (no irreducibility test), emits labelled blocks + `while(true)` + multi-level `break` that map 1:1 onto JS. Readability rewrites (`while(c)`, `for`, `switch`, early-return flattening) are separate, individually testable AST passes. Exception regions are carved from the handler table *before* structuring; exception edges never enter dominator computation. See docs/PRIOR-ART.md.

## D8 — Parser probes the layout; it never trusts the version field alone
Verified from bytes: v98 exists in two header layouts and v99 in two opcode tables without a version bump. Opcode/layout tables are generated per Hermes commit SHA from MIT sources, and the parser selects them by structural probing plus version. Silent misdecode is risk R1.

## D8a — An undecidable v98 opcode table defaults to `hbc98-late` (warned), `strictLayout` refuses
Small v98 files can decode and verify under both `hbc98-late` and a `hbc99-*` table while disagreeing on some functions (below the first distinguishing opcode the tables coincide). The probe is already exhaustive (full-file structural verification), so no further static check separates them. Choice: when `version === 98`, `hbc98-late` is among the verified survivors and the disagreement is not provably immaterial, assume `hbc98-late` (the only public v98 producer is hermes-compiler 250829098.x, used by RN 0.85/0.86; the other survivors are v99 tables, which contradict the declared version) and emit `W_LAYOUT_ASSUMED` naming the assumption and the overrides: `--opcode-table=<id>` (explicit, no warning) or `--strict-layout` / `strictLayout: true` (restores the D8 `E_LAYOUT_AMBIGUOUS` refusal). Rejected: keep throwing by default (callers had to special-case a growing fixture list, `KNOWN_AMBIGUOUS_V98`, now empty); silently picking (violates D8). `--force-v98-table` is now a no-op kept for compatibility.

## D9 — v97+ generators/async get a runtime shim first
Static Hermes removed the generator opcodes; bodies are compiler-lowered state machines. v1 emits `__hbc_makeGenerator(body, env)` as the provably-correct floor; `yield` recovery is v2. Pre-v97 keeps opcode-driven generator recovery.

## D10 — Fixture corpus must exercise every table before M4
Literal buffers, object shape table, BigInt table and switch jump tables are empty in all original fixtures (R5). `tests/fixtures/constructs/` compiled with and without `-O`/`-g`, plus one real Metro bundle, are prerequisites for the emitter.

## D11 — Incremental, fixture-driven development
Build the baseline first (parser → disassembler → CFG → Ramsey structurer → emitter with the D9 shim), until *every* fixture decompiles to JS that passes the equivalence checker — ugly output is fine at this stage. Then iterate one construct at a time: pick the next `tests/fixtures/constructs/<NN-topic>`, add a targeted recovery pass (e.g. `while(c)`, `for-of`, `switch`, closure naming), with the fixture as its red→green test, and the full corpus as the regression gate. Each pass is its own module under `src/passes/`, individually testable and toggleable. Order of passes follows the fixture numbering unless a dependency forces otherwise. The equivalence checker never regresses: a pass that improves readability but breaks any fixture is rejected.

## D12 — Every recovery pass is matcher + writer + checker, catalogued
Each pass under `src/passes/<name>/` exports a pure `match(node, ctx) → Match | null` (recognises one Hermes lowering idiom, never mutates), a `rewrite(match) → node` (emits the idiomatic JS for exactly the captured shape), and a local `check(before, after)` (asserts the rewritten subtree preserves control-flow entry/exit edges; failure aborts the pass for that site and leaves the correct-but-ugly form). `docs/LOWERING-CATALOGUE.md` lists every idiom with its matcher, writer, and the fixture that exercises it; adding a construct = one catalogue row, one fixture, one pass directory. The full-corpus equivalence run is the regression gate for every pass.

## D13 — Test tiers by cost
- **Gate** (every commit, seconds): `tests/fixtures/constructs/**` + `hermes-dec-sample` through parser/disasm goldens and the equivalence checker.
- **Sweep** (nightly/on demand, minutes): harvested Hermes lit tests, test262/quickjs subsets, Tier 2 bundles via recompile round-trip (D3).
- **Hardened** (after the gate passes): obfuscated variants of gate fixtures (`javascript-obfuscator`: control-flow flattening, string-array encoding, dead code) — these change CFG shape, unlike minification, which Hermes already erases. Minified variants are kept only as a control proving name-erasure. See tests/fixtures/OBFUSCATION.md.
New gate fixtures must be the red→green test for a pass or a minimised regression from a sweep failure; bulk corpora never enter the gate.

## D14 — Ground truth is the Hermes VM running the original `.hbc`, not Node running the source
Hermes diverges from spec/Node on per-iteration `let`, TDZ with shadowing, and sloppy `arguments` aliasing, and does so at every version tested (84, 89). The decompiler must reproduce the bytecode's behaviour. Therefore: where a Hermes VM for the fixture's version exists, its trace is the reference; `expected.txt` (Node) is the reference only when no VM is available and the fixture is not in the known-divergence set. Building Hermes from source for v94/v99 VMs is a sanctioned toolchain task (`hermes-engine-cli` stops at HBC 89).

## D15 — Equivalence verdicts are three-valued; oracle ladder cheapest-first
`node --check` → trace equivalence (D2) → differential fuzzing of exports → recompile round-trip (D3). PASS / DIVERGENT / INCONCLUSIVE; INCONCLUSIVE (timeout, empty trace, missing oracle) never counts as PASS. Round-trip similarity is a per-function ratchet, not a global percentage, because one extra instruction cascades through register allocation. See docs/EQUIVALENCE.md; `tools/equiv/` is the reference implementation to be promoted into `src/harness/`.

## D16 — Test corpus categories
Supersedes the tier list in D13 with an explicit taxonomy; each category has its own directory under `tests/fixtures/`, its own oracle set (D15), and its own place in CI (gate vs sweep).

| Category | Dir | Source available | Oracles | CI |
|---|---|---|---|---|
| C1 Constructs | `constructs/` | yes | trace (Hermes VM per D14, else Node), fuzz, round-trip | gate |
| C2 Construct variants | `constructs/*/source.{obf,min}.js` | yes | same as C1 | gate (min), sweep (obf) |
| C3 Open-source RN apps | `bundles/<app>-<rn>/` | yes (MIT/BSD/Apache) | round-trip, `node --check`, disassembly diff | sweep |
| C4 Hardened builds of C3 | `bundles/<app>-<rn>/hardened/` | yes | same as C3 | sweep |
| C5 Proprietary APK bundles | `local-corpus/` (gitignored) | **no** | parse, `node --check`, round-trip only | sweep, skipped as INCONCLUSIVE when absent |

C5 rules: never commit the bundles or anything derived from them; `tools/extract-apk-bundle.sh <apk>` extracts `assets/index.android.bundle`, records sha256 + Hermes version into `local-corpus/MANIFEST.json` (which *is* committed, hashes only). Only APKs the user has legitimately obtained; analysis is local. C4 is produced by `tests/fixtures/build.sh --variants` with the D13 obfuscator config.

## D13a — Hardened-tier caveat
T3 found `hermesc` (even `-O0`) collapses javascript-obfuscator's `while(true){switch(ip)}` dispatcher back to linear code when the state index is compile-time derivable, so control-flow flattening is partly undone before we see it. The obfuscated tier still stresses string-array decoding, dead-code, and split strings; genuinely irreducible-CFG stress must come from hand-built fixtures or from computed-state obfuscation (`ip` derived from runtime values). Track under T-hardened on the task board.

## D17 — npm package recognition via bytecode signatures (planned, post-baseline)
Metro preserves module boundaries (`__d(fn, id, deps)`) and `hermesc` is deterministic, so known npm packages can be recognised by fingerprinting normalised function bytecode (FLIRT/Function-ID style) built offline by bundling curated package versions with matching Metro + hermesc. A high-confidence whole-module match is emitted as `require("<pkg>")` plus a dependency entry; partial matches are annotated, never silently replaced. Implemented as a D12 pass with a checker that re-bundles the replacement and confirms bytecode equality. Depends on M1–M2 and the D3 normaliser; scheduled after the M4 baseline.

## D18 — Multi-frontend architecture (planned)
Format-specific: parser, disassembler, CFG builder, lowering catalogue. Format-independent: structurer, emitter, pass framework, harness. Keep the boundary explicit as a `Frontend` interface (`bytes → { cfg per function, tables, version info, runtime-semantics profile }`) so additional inputs can be added without touching the generic layers. Candidate frontends, by payoff: (1) plain-JS bundles — Metro/Expo without Hermes, and **Capacitor/Cordova/Ionic** web builds (`assets/public/`, webpack/Vite chunks): no decompilation; un-bundling via reusable tools (webcrack MIT, wakaru Apache-2.0), then D17 package recognition on minified JS and D19 project-tree/screens output with router-based route discovery; (2) V8 bytecode from Electron/Node (`bytenode` `.jsc`) — new audience, version-fragile, trace oracle only; (3) QuickJS bytecode. Not pursued until M5 is underway on Hermes. **Amended 2026-08-30 (issue #2):** at M4 the boundary is intent, not an invariant — the emitter reads `HbcModule` directly by design. Building the `Frontend` seam is the **first M6 task**, before project-tree output, and is not a prerequisite for M5 passes (which operate on the tree IR, above the seam).

## D17a — The signature DB is a cache; unknown modules are guessed then confirmed via npm
Matching is two-stage. (1) **Guess**: for each unmatched Metro module, derive candidate `package@version`s from evidence, each clue weighted: native-module registrations (`NativeModules.X` / `TurboModuleRegistry.get('X')` names map near-uniquely to npm packages); APK-side evidence when the APK is available (manifest permissions such as `BILLING`, bundled `.so` names, Gradle-generated package classes, `google-services.json`); string constants (package names in error/warning prefixes, `displayName`s, version strings, URL/API-host constants, licence banners); Metro dependency edges to already-identified modules; function count/shape. Clues with no direct name go to (a) source code search on distinctive string constants — Sourcegraph/grep.app/GitHub index nearly all npm package sources and string literals survive compilation unchanged — and (b) registry dependency inference (packages depended on by an identified requirer and depending on an identified requiree); failing those, an npm registry search query (e.g. terms from a payment permission + a module name) whose top results are candidates; the confirm stage settles them. (2) **Confirm**: `npm pack` each candidate (exact version if evidenced, else nearest by publish date to the app's RN release), bundle + compile with the toolchain matched to the bundle's HBC version, fingerprint, match; on success store the signature in `tools/pkgsig/db/` so it's free next time. The curated starter set only seeds the cache. `hbc2js deps <bundle.hbc>` lists guessed and confirmed dependencies with confidence; `--confirm` performs the npm stage (network, opt-in). Never executes package code — only bundles it.

## D17c — Bulk-fingerprint the popular tail (planned)
npm has no function-level search, so precompute: the ~3,000 packages covering most RN apps, at their common versions, compiled per Hermes version on the remote build node (pure compute), stored as a few-hundred-MB signature DB distributed separately from the repo (fetch-on-demand). Turns the common case into a local lookup; D17a's guess/confirm handles the tail. **Maintenance:** refreshed on a schedule (weekly cron on the remote build node, later GitHub Actions) that fingerprints only new package versions and new Hermes versions; the DB is **append-only** — signatures are never removed, because apps in the wild ship package versions that are years old — and each refresh is published as a versioned, fetch-on-demand release with all prior releases kept as an archive. The repo carries only the index and the build scripts.

## D17b — Signature DB layering; the tool must work with no shared DB
Lookup order: **project-local** (`<out-dir>/.hbc2js/sigdb/`, or `--sigdb <dir>`; written by `hbc2js deps --confirm`, committed with a decompilation project so results are reproducible offline) → **user cache** (`~/.cache/hbc2js/sigdb/`) → **shared** (`tools/pkgsig/db/` in this repo; optional seed; `--no-shared-db` disables) → **guess-and-confirm via npm** (D17a; network is opt-in: `--online` for the registry search, `--confirm` for the confirm stage; `--offline` forces both off). One file format across layers, so project DBs can be contributed upstream by copying. Seeding the shared DB uses the corpus apps as queries (npm packages only ever get fingerprinted; never app code).

## D19 — Output is a project tree, split per Metro module, with a screens index
Metro preserves one `__d(fn, id, deps)` entry per source file, so M6 emits one file per module with `require` edges restored, under `<out-dir>/src/`. Module names come from evidence in priority order: leaked relative import paths in strings, component `displayName`, react-navigation route registrations, error/warning prefixes, `package.json`-style name/version strings; otherwise `module_<id>.js` with a comment listing what requires it. Recognised npm packages (D17) are removed from `src/` and listed in the emitted `package.json`. A `SCREENS.md` index maps navigator route names → screen module file → components rendered, giving a per-page view of the app. Entry module becomes `index.js`.

## D22 — The M4 runtime-helper set is "every VM primitive with no JS surface form", not literally four
Spec 05 §7.3 lists four sanctioned helpers and says a fifth needs a decision here.
Implementing the baseline showed the *criterion* in §7.1 is right and the *count*
was an underestimate: the construct corpus reaches VM primitives that have no
direct JS form beyond the generator protocol, `arguments` reification and
`CallBuiltin`. The emitted set, each emitted only when used (EM-03):

| Helper | VM primitive |
|---|---|
| `__hbc_makeGenerator` | v≤96 generator resume protocol (`SaveGenerator`/`ResumeGenerator`), driving the frame factory spec 05 §7.2.1's state contract requires |
| `__hbc_makeGeneratorLowered` | v≥97 `CreateGenerator` shim (D9) |
| `__hbc_arguments` | `ReifyArguments` — an **unmapped** object (D14/§8) |
| `__hbc_empty` | the "empty" sentinel `LoadConstEmpty` writes and `ThrowIfEmpty` tests; collapsing it to `undefined` would erase every TDZ check the bytecode *does* have |
| `__hbc_iterBegin` / `__hbc_iterNext` / `__hbc_iterClose` | `IteratorBegin`/`IteratorNext`/`IteratorClose`, each of which writes two registers |
| `__hbc_pnames` / `__hbc_nextPName` | `GetPNameList`/`GetNextPName` |
| `__hbc_HermesInternal` | the Hermes *host* object; `hermesc` lowers template literals to unconditional `HermesInternal.concat(...)` with no fallback, so output that reads it off `globalThis` runs nowhere but Hermes |
| `__hbc_declareGlobal` | `DeclareGlobalVar` — a non-configurable global binding (D22b) |
| `__hbc_defineOwn` | an object/array literal element store (`PutOwnByIndex`, `DefineOwnInDenseArray`, `PutOwnByVal`, `PutNewOwnById`, `PutOwnBySlotIdx` on a fresh object) that no literal pass folded: an own data define, never a [[Set]] (findings row 18, putown-define-1221). `Object.defineProperty` is its surface form, but read at call time it is the program's (patchable) global and its descriptor reads Object.prototype's `get`/`set`/`value`; the helper captures the intrinsic at install time and passes a null-prototype descriptor, like `__hbc_declareGlobal`. Emitted only when a flagged store survives the passes (`hasOwnDefine`, `src/emit/ast.ts`), so folded literals are unchanged. A define onto a key the fresh literal already holds as an own data property (Hermes' placeholder `null`, then `PutOwnBySlotIdx`/`PutNewOwnById`) is demoted back to `o.k = v` by `src/emit/own-define-demote.ts`: the own writable data property shadows any prototype accessor, so the [[Set]] runs no code. Only while nothing can reach the object: its binding is captured by no nested function, and every statement up to the store is straight-line and does not mention it (nor `eval`, nor raw text). It also keeps hermesc's environment layout on recompile (constructs/120: a call to the module-level helper made `makeModule` capture an outer variable) |
| `__hbc_b_*` (18) | the **internal** entries of the `CallBuiltin` table — `arraySpread`, `copyDataProperties`, `copyRestArgs`, `spawnAsync`, `getTemplateObject`, … — which are runtime intrinsics, not JS globals |

Builtins that *are* real globals (`Math.floor`, `JSON.stringify`, `Object.keys`,
`String.fromCharCode`, `globalThis.Symbol`, …) get no helper: `src/emit/builtins.ts`
emits the call directly. `exponentiationOperator` is inlined as `a ** b` for the same
reason — §7.1 forbids a helper for anything with a JS surface form. Every helper is
self-contained, emitted inline, and covered by a test; the only module state is
`__hbc_b_getTemplateObject`'s cache (tagged-template object *identity* is observable
and cannot be reproduced without one) and `__hbc_delegated` (`CallBuiltin
generatorSetDelegated` names no generator — it always means "the one currently
stepping").


## D22b — `DeclareGlobalVar` is a D22 primitive (`__hbc_declareGlobal`)
`DeclareGlobalVar "x"` has a surface form, `var x` in script global code, but
hbc2js never emits into script global code: single-file output wraps the global
function in an IIFE and `--split`/export put it in CJS files, where `var x` is a
local. In every context hbc2js emits into, the primitive therefore has no JS
surface form, which meets D22's criterion. Its previous lowering,
`if (!hasOwn(globalThis, "x")) globalThis.x = undefined`, was a `[[Set]]`: the
binding came out configurable (`delete` returned true, fixture 1241) and an
inherited setter ran instead of defining it (`__proto__`, fixture 1230, which
had its own `defineProperty` special case, now folded in). The helper does what
the VM's `declareGlobalVarImpl` does (measured on the v94/v96/v99 VMs, fixtures
1300-1302): a new name gets `{value: undefined, writable: true, enumerable:
true, configurable: false}`; an existing configurable property keeps its value
and becomes writable, enumerable and non-configurable; an existing
non-configurable one is untouched. It captures `globalThis`,
`Object.getOwnPropertyDescriptor`, `Object.defineProperty` and
`hasOwnProperty` at install time and uses null-prototype descriptors, so
program code that patches them or plants `get`/`set`/`value` on
`Object.prototype` cannot change it. Every define carries an explicit `value`
because node:vm's global interceptor (the harness sandbox) turns a value-less
data descriptor into a non-writable property. Every version, unconditional
(q5-declglobal-1214).

Exported or `--split` output run under Node's real global therefore reconfigures Node's own configurable globals that the program declares with a top-level `var` (e.g. Metro's `var process = this.process || {}` makes `globalThis.process` non-configurable), matching the Hermes VM.

## D16a — On-device round-trip tier (C6)
For apps whose source and build we control (RN template, react-navigation example), the ultimate test: decompile → recompile with `hermesc` → repackage the APK → install on an attached Android device via adb → launch → compare screenshots and logcat with the original build. Runs as a sweep-tier test when a device is present, INCONCLUSIVE otherwise. Never applied to proprietary APKs. **Tiering:** too slow for the per-commit gate, but it is the control for the M5 ladder — it runs as part of every pass review (after each pass lands), because it exercises the real RN runtime loading real decompiled bundles, which the fixture harness cannot. Later: nightly on the remote build node with a headless emulator.

## D19a — Multi-bundle apps are decompiled as one app
Apps may ship multiple Hermes bundles: `hbc2js <app.apk>` therefore treats the APK as the unit: enumerate every bundle (`.hbc`, `.bundle`, plain JS), decompile each, resolve cross-bundle module references (a feature bundle's external requires bind to the shared bundle's exports), de-duplicate bytecode/JS twins by content, and emit one project tree with a subdirectory per bundle plus `BUNDLES.md` describing the graph. Dependency extraction (D17) runs once over the union so shared packages are reported once. Single-bundle apps are the degenerate case.

## D17d — Dependency extraction is scored against ground truth from our own builds
For every open-source app we bundle (C3), also emit Metro's source map (`--sourcemap-output`), which records the source file — hence the npm package and version from its `package.json` — of every module. That is the per-module ground truth. A `deps-truth` test runs `hbc2js deps` on the bundle and reports **precision** (packages reported that are truly present), **recall** (present packages found), and per-module attribution accuracy, with the false positives and misses listed by name. Thresholds gate CI: false positives at "confirmed" tier must be zero; guessed-tier precision is reported, not gated. Same for `.obf`/`-g` variants so fingerprinting must be robust to debug info and obfuscation.

## D20 — Output language is JavaScript; framework recovery is a pass layer
Hermes bundles are React Native, i.e. React compiled to JS — there is no Vue/Svelte in them. Output is always JavaScript. Framework-level readability comes from passes: **JSX recovery** (`React.createElement`/`jsx` call trees → JSX; component `displayName`s → names) joins the M5 ladder as a high-value pass. For the plain-JS/Capacitor frontend (D18), Vue render functions → `.vue` SFC recovery is feasible and Svelte's imperative output is hard; both are D18 items, not Hermes work.

## D21 — Release benchmark page (planned)
At release, a script-generated comparison: the same bundles through hermes-dec, hermes-decomp, droidsaw-hermes and hbc2js, measured on runs/`node --check`, equivalence-gate result, structures recovered (loops/try/generators), % of modules stripped as recognised dependencies, time per MB. Claims in the README come only from that script's output.

## D12a — Passes are self-contained modules; implementers read one page + one spec
Each pass is `src/passes/<name>/{index.ts,match.ts,rewrite.ts,check.ts}` plus `tests/gate/passes/<name>.test.ts` (corrected from an earlier, never-implemented `src/passes/<name>/<name>.test.ts` — `loop-cond.test.ts` already lives under `tests/gate/passes/`, and `tests/gate/passes/imports.test.ts` requires that file to exist per registered pass) and one catalogue row. Which spec: an idiom rung's (a numbered catalogue row) is `docs/lowering/<idiom>.md` §§1–7; a readability rung's (an `R`-numbered row — it recognises no Hermes idiom, so it has no `docs/lowering/*.md` evidence file) is `docs/specs/passes/NN-<rung>.md`, same seven sections. `docs/specs/passes/00-LADDER.md` is the ladder's architecture document, not a per-rung spec. The framework contract (tree-IR node types a pass may touch, the `Pass` interface, the registry, per-site abandonment, how to run one pass on one fixture) is a one-page `src/passes/README.md`. A pass may import only the shared pass framework (`src/passes/driver.ts`, `registry.ts`) (`tree.ts` for stage A, `ast.ts` for stage B) and `src/structure`'s public IR/verifier types — never `src/emit`, `src/cfg`, or another pass. Consequence: a pass can be implemented by a cheap model that has read exactly two documents, and reviewed in isolation. Enforced by an import-boundary test.

**Note (2026-11-30): late reruns have no directory.** A registry entry with `rerunOf: X` (`src/passes/types.ts`) re-applies registered pass X later in the order — today only `call-shape-late` (`rerunOf: "call-shape"`, spec 04 R3k, see the D23 late-rerun exception). It is built in `src/passes/registry.ts` (framework, so it may import X's index) as `{ ...X, name, rerunOf, targets, after, before }`; it has no `src/passes/<name>/` directory. `tests/gate/passes/imports.test.ts` keeps the isolation guarantee: X must be a registered non-rerun pass with its complete directory, the entry's `match`/`rewrite`/`check` must be X's by identity, its stage X's, it must be ordered after X, and it still needs its own `tests/gate/passes/<name>.test.ts`. A rerun that needs any code of its own is a new pass with its own directory.

**Note (2026-12-21, gvr-fix-1221): shared helpers go to the framework.** When two rungs need the same helper, it moves into a framework module under `src/passes/ast-*.ts` and is re-exported from `ast.ts`; a rung never imports a sibling pass's file and never reaches `src/emit` directly. Examples: `declaredNames`/`isShadowed` (`ast-scope.ts`, shared by `global-access` and `global-var-read`) and the emitter's `withOrigin` stamp (re-exported through `ast-provenance.ts` for `single-use-inline`). Every pass keeps its own `rewrite.ts`, even when the rewrite is a single call into `match.ts`.

## D22a — Adversarial fixture tier: deliberately hard-to-decompile code
The 57 construct fixtures are "normal" code; reviews keep finding correctness holes (e.g. call-shape H1's getter double-eval) that the tame corpus never exercises. Add `tests/fixtures/adversarial/<NN-name>/` — programs written to *break* the decompiler: evaluation-order traps (side-effecting getters/Proxies as callee/receiver/arg, receiver double-eval, argument order), closures over loop vars, try/finally with control flow in the finally, generator/async edge cases (yield in finally, .return/.throw, delegation, microtask order), value oddities (BigInt, -0, NaN, Symbol keys), class private/static/accessors, side-effecting destructuring defaults, TDZ/hoisting. Each: deterministic, print-only, one hard pattern, compiled all versions, `expected.txt` from Node. A fixture that makes `hbc2js` DIVERGE or ERROR is a **found bug**, not a gate failure: it goes to `docs/BUGS.md` + the **reported-but-non-gating** `adversarial` sweep tier until fixed, then graduates to the gate. Fixtures that pass join the gate. Goal: the oracle, not manual review, catches these.

## D17e — Dependency-recall benchmark on a purpose-built RN app (backlog)
The headline claim is "strip the ~85% library bloat." Add a standing test that MEASURES it on a **properly-built** RN app with a known dependency set, not toy fixtures. Build a fixture app (`tests/fixtures/bundles/deps-benchmark-app/`) whose `package.json` deliberately pulls in the common RN "bloat" set (react, react-native, @react-navigation/{native,stack,drawer,bottom-tabs}, redux+react-redux+@reduxjs/toolkit, lodash, axios, moment/dayjs, react-native-reanimated, react-native-gesture-handler, react-native-svg, react-native-safe-area-context, zod, formik, …), with a tiny amount of app code importing each. Bundle with `react-native bundle` + a Metro **source map** → per-module ground truth (which package each module belongs to, D17d). Then `hbc2js deps` and report **recall two ways: by module count AND by instruction weight** — "of the dependency code actually in the bundle, what fraction did we identify?" — plus false-positive rate. Wire as a sweep-tier benchmark (INCONCLUSIVE without the fixture/network), assert a **floor** so recall can't regress, and print the headline % (target: most of the bloat). Run at HBC 94 and 96/98 (build the app at a couple of RN versions) so version-skew is exercised. This is the number that answers "is the tool doing its job"; track it in STATUS as it improves with the bulk DB + version-tolerant matching (issue #14).

## D17f — Seed the signature DB from real open-source apps' EXACT dependency versions
Recall depends on the DB carrying the exact package *versions* apps ship (we sampled ~few versions/package; a 0.72 signature can't match a 0.73 app). Fix by building the DB from reality: for each open-source RN app we can build ourselves (has package.json + lockfile → exact versions, and a Metro source map → per-module ground truth), compile it, fingerprint **every dependency at the exact version the app uses**, add to the DB, and **verify the tool recovers ~100% of that app's known deps** (this is the D17e/D17f benchmark). Then a black-box app's deps are likely versions already fingerprinted from other apps → high recall. Complements on-demand `--confirm` (which fetches the exact version per-app when the DB misses). This is the primary path to the "strip ~85% bloat" goal.

## D17g — String-candidate detection + brute-force version confirmation
The "force" that removes the pre-seeded-version requirement. Two stages:
1. **Candidate by strings (version-independent):** a module's string constants (error messages, `node_modules/<pkg>/…` paths, distinctive identifiers, license banners) identify the LIKELY package even for a version we never compiled. High-recall candidate list; strings survive compilation and rarely change across versions.
2. **Confirm by trying versions (exact):** for each candidate, fetch its npm versions, compile at the app's detected HBC version, and match against the module's normalized bytecode. The version that matches confirms the package AND pins the exact version. Cache the winning signature (grows the DB, feeds D17f).
Efficiency (don't compile hundreds): narrow the version range first (string-leaked version, the app's RN release, publish-date window), then **binary-search by publish date** (bytecode drifts ~monotonically across releases), stop at first exact match — usually a handful of compiles per candidate. For the string-candidate step, REUSE existing web-JS library-detection signature sets rather than reinventing — Retire.js (has permissive signature data) and Wappalyzer-style name/path/error-string patterns already map distinctive strings → package; adapt them as the candidate seed (no such data exists for Hermes *bytecode*, which is why stages 2 compiles). This is the on-demand backbone: string-candidate → bounded brute-force confirm → cache. Combined with D17f (pre-seed from real apps) it targets the ~85%-bloat-stripping goal without needing every version pre-loaded. Extends D17a's `--confirm`.

## D17h — Anonymous library classification: mark a module "library, ignore it" WITHOUT naming it
Naming a dep (package@version) is the hard problem; CLASSIFYING a module as third-party-library-vs-app-code is easier and delivers the core goal (shrink the RE surface to the app's own code). Ship this as a first-class capability, separate from naming:
- **Primary signal — cross-app recurrence:** a module whose normalized content hash appears in N+ *unrelated* app bundles is shared library code by definition (an app's own logic never recurs across many apps). Build a "commonality index" from the corpus of large bundles (own + open-source; proprietary hashes only, per D16). Recurrence ≥ threshold → mark **library (anonymous)**.
- **Supporting signals:** `node_modules/<...>` paths / package names in the module's strings; structural shape (many tiny functions, no app-specific routes/strings/asset refs).
- **Output = two tiers:** (1) NAMED deps → package.json (D17f/D17g); (2) ANONYMOUS library — "third-party boilerplate, ignorable," no name. The HEADLINE metric becomes **% of bundle that is app-code vs library** (by instruction weight), which anonymous classification can push high even when naming recall is low. The analyst's real need — "show me only the app's code" — is met by tier 2 alone. This is arguably the FIRST recall win to ship.

## D17j — Custom-vs-library classification from the app's OWN vocabulary (corpus-independent) (formerly written D17h-b)
What matters most is 'is this the developer's custom code?' — answerable WITHOUT naming and WITHOUT a big cross-app corpus, using signals inside the single bundle:
- **App-vocabulary presence (primary):** learn the app's own vocabulary from the bundle itself — the most frequent app-specific string constants (route/screen names, the app's API hostnames, UI copy, the app's own scoped package name / bundle id, distinctive identifiers) and what the entry module transitively imports. A module that references the app's vocabulary → CUSTOM. A module with only generic strings → LIBRARY.
- **node_modules path evidence:** `node_modules/<pkg>/…` (and package-name) substrings in a module's strings → library (many bundles retain some; when a Metro source map is present it's definitive).
- **Structural shape:** many small pure utility functions, polyfill patterns, no app-domain strings → library; app-specific strings / JSX screen trees → custom.
These are the PRIMARY classify signals (work on a brand-new app out of the box); cross-app recurrence (D17h) is a bonus that improves with corpus size. Headline metric stays 'app-code vs library by instruction weight'. Getting custom-vs-not right is more valuable than naming the library.

## D17i — Dependency workflow is staged: isolate → classify → name
The canonical deps pipeline, in stages so each ships value independently and a failed later stage never blocks an earlier win:
1. **Isolate** — split every Metro module (`__d(fn,id,deps)`) into its own file with `require` edges restored (= M6/D19 module splitting). Output: files, unnamed.
2. **Classify (library vs app code, WITHOUT naming)** — per file, decide third-party-library vs the app's own code via D17h (cross-app recurrence + `node_modules/…` strings + structural shape). Library files → a `vendor/`/`node_modules`-style area; app code → `src/`. **This stage alone delivers the headline goal** ("show me only the app's code"); it does not require naming or versioning.
3. **Name / find on npm** — only for the library files: exact-version DB match (D17f); for misses, string-candidate → brute-force version confirm (D17g). Hit → `node_modules/<pkg>@<ver>/` path + `package.json` entry. Miss → stays an anonymous vendored-library file (still ignorable).
Value ladder: isolate → files; classify → "app code vs boilerplate" (the real win); name → reconstructed package.json + node_modules. Because isolate+classify precede naming, the hard/uncertain naming step never blocks the useful output. Implement in this order.

## D23 — Stage invariant: structure-recovery before renaming; matchers migrate toward def-use, not register identity
Renaming happens after all structure recovery: the tree stays in "computer language" until it is lifted to natural language. Formalised in `src/passes/registry.ts`: every stage-B pass rung is either a **structure-recovery** rung (rewrites *shape* — `expr-rebuild` … `optional-chain`, `jsx-recover`) or a **pure-renaming** rung (`fn-naming`, `reg-split`, `var-naming` — each already documented "no statement moves, no expression changes shape"). All structure-recovery rungs are registered before all renaming rungs, using the registry's existing `after`/`before` mechanism (no new framework): a renaming rung may assume the tree's shape is final; a structure rung may assume every register still carries its original bytecode identity, because renaming has not run yet. This resolves `docs/BUGS.md`'s 2026-09-02 P-11b row: `jsx-recover` is a structure-recovery rung (it turns a call *shape* into a JSX node) that the old order ran *last overall* — after `reg-split` and `var-naming` — so `reg-split`'s per-store register renaming corrupted the def-use pattern `jsx-recover`'s matcher keyed off before `jsx-recover` ever saw the tree. Moving `jsx-recover` to the end of the structure-recovery block (still opt-in, still before the renaming block) fixes the interaction at its root; `reg-split` no longer runs before any structure rung, so the P-11 default-on follow-up closes and `reg-split.optIn` flips to `false`.

**Forward rule (extends CONSOLIDATION §B's "no name-shape regex in tests" spirit from tests to matchers, QUEUE item 2b):** a pass's `match.ts` should key off def-use / value-flow shape (what a register is *defined from* and *used for*), not off a specific register name or numbering — a matcher keyed on identity is exactly what broke here, and the class of bug recurs for any future renaming rung placed ahead of a shape-matching one. Existing matchers migrate gradually rather than as one review-blocking rewrite; `jsx-recover`'s matcher is the first candidate (it is the one this decision's bug hit), reviewed as its own task, not a side effect of this one.

**Exception: late reruns on finer names (2026-11-30).** A stage-B rung may register *after* `reg-split` when it adds no new rule and only re-applies an earlier rung's own proven rewrite to the split tree, where each live range now has its own name: `web-dead-store` (spec 35, R19 — a dead store to an unread web) and `call-shape-late` (spec 04 §4 R3k — R3h's every-write-`undefined` receiver census, unchanged, now sees one live range per name). Such a rung is sound on either side of the split (its proof reads every write of a name, so finer names can only make it accept more), keys off def-use not register numbering, and stays before `var-naming`. A rung that needs a new rule or new shape recovery still belongs in the structure-recovery block.

## D24 — The structurer's recursion budget is spent on nesting, and a host stack overflow is converted at exactly one place
`ramsey` (`src/structure/structure.ts`) recursed once per *block*: a straight line of blocks with nothing nested inside it cost as much stack as a genuinely nested one, so `maxDepth` (default 1500, documented as a nesting guard) never got to fire on flat input — V8's real stack ran out first, with a raw `RangeError` (docs/BUGS.md 2026-08-30, T14). Two rules follow, and both are load-bearing:

1. **A `doTree` frame means nesting, never length.** A `jump`/`fallthrough` chain is walked iteratively in one frame: `doBranch` is split into `resolveBranch`, which returns either a finished `Stmt` (`break`/`continue`) or the *id* of the next subtree, and `doTree` loops on the id instead of recursing. Everything that is really nested — branch arms, switch arms, try bodies, merge kids, loop bodies — still recurses and is still what `maxDepth` counts. The output is unchanged by construction: `seq` flattens nested `seq` nodes, so accumulating a chain's leaves into one list yields exactly the tree the nested form built, and the leaf side effects (`emitted`, the expansion budget, `seenBlocks`) keep their order. This is the preferred fix because it makes the guard mean what it says rather than merely surviving its failure.

2. **One conversion site for host stack exhaustion, at `ramsey`'s entry.** How many native frames one nesting level costs is a property of the host (stack size, Node version, inlining), not of this code, so on a cramped or already-deep stack V8 can still run out before a *nesting* count of 1500 — measured: 3000 genuinely nested levels overflow on macOS/Node before the guard fires. `ramsey` therefore catches a `RangeError` whose message contains "Maximum call stack size exceeded" around its single top-level `doTree` call and rethrows it as `Hbc2jsError` `E_TOO_COMPLEX` (functionIndex + section). It is caught *there and nowhere else*: at the entry point the stack is fully unwound and nothing of the failed attempt survives, whereas an inner catch could swallow an overflow raised by unrelated code and continue with a half-built tree. It is deliberately not turned into `NeedDispatch` (which `auto` would answer by falling back to dispatch mode): a stack overflow says the host could not finish the analysis, not that the graph is irreducible, and silently downgrading to a dispatch-loop decompilation would hide that.

Consequence for tests: assertions about this behaviour must be stack-size independent — the flat cases because a chain now costs O(1) frames, the nested case because both guards produce the same `E_TOO_COMPLEX`. That is what makes `tests/gate/structure/recursion-guard.test.ts` portable where the two earlier attempts to pin the bug (which measured the host's usable stack) were not.

## D25 — Scoped single-function readable decompile: global analysis is paid once, per-function structure+emit is not
`hbc2js decompile <bundle.hbc> --fn N` (and the library entry `decompileFunction(bytes, N, opts)`) render ONE function's readable JavaScript — with its nested closures placed inside it exactly as the whole-module render would place them — without structuring and emitting the other functions of the bundle. The mechanism is a new `EmitOptions.onlyFunction` on the same `emitModule` (no fork of the pipeline).


**What is inherently global, and is therefore computed once regardless of scope.** Closure environment ownership spans functions, so the env graph (`src/cfg/env-graph.ts`) is a whole-module fixed point (it decodes every function and iterates creation sites to resolve which environment each closure captures and where each slot is declared). Placement (`parentOf`/`childrenOf`, the joined-rehost and orphan-hosting rules in `emitModule`, `src/emit/placement.ts`) and the copy/recursion-group/loop-local tables are functions of the *whole* env graph — an orphan's host is chosen from all functions, a joined closure's home is the lowest common ancestor of ALL its creation sites — so scoping them to N's subgraph could change a placement decision. We do not attempt it: the scoped path runs the full global analysis and setup and only skips the per-function structure+emit of everything outside N's subtree.

**The guarantee, and the truth rule.** Every function's PRIMARY (copy-0) emission in the whole render is reached through the `childrenOf` tree with a context of `{path:"", remap:undefined}` — the only thing that varies down that tree is the `hosted` set of extra-copy names an ancestor already emitted. The scoped path reconstructs that exact `hosted` set by walking N's ancestor chain and simulating the extra-copy accumulation (O(chain depth), emitting no sibling), and keeps the ancestors marked `active`, so `emitOne(N)` reproduces N's slice **byte-for-byte** — same children, same inline/hoist decisions, same names — modulo only the top-level indentation of a fragment vs a nested body. This is asserted programmatically in `tests/gate/emit/scoped-decompile.test.ts` (scoped node deep-equals the whole-render node for a sample of functions incl. nested closures + captured variables, across versions). Because the fragment does not emit N's parents, identifiers N captures from enclosing scopes (`_e<env>_<slot>`, outer `_fn<n>`) legitimately appear free; a header comment marks the output as a scoped render and names exactly those captured identifiers (the line is omitted when there are none -- e.g. a module factory in the export tree, where an unconditional "appear free" line once misled a reader into reporting declared `_eN_M` parameters as undeclared), and the module scope-check (`collectUnbound`/`checkBindings`) is intentionally not run on the fragment. Nothing is printed differently from the full render without that header saying so.

**Amendment (fn-fast-1214): the global analysis is now scoped too.** Paying the whole env graph per `--fn` call cost minutes and > 4 GB on 15-30 MB bundles, so `decompileFunction` passes `AnalysisOptions.scopeTo: N`: one transient pass decodes every function (keeping none) to find the "creates / names function" relation (any `function`-role operand, plus the class ops' constructor immediate), and only the connected component holding N -- with the GLOBAL function's own edges left out, so each Metro module factory is its own component -- plus the global function is decoded, CFG'd and walked by the env-graph fixed point. Env node ids stay the whole-module ids (functions outside the family contribute inert placeholder nodes from the scan), so `_e<env>_<slot>` names match. The emit layout, orphan placement, return-annotation call sites and the this-free / closure-slot / babel-async censuses iterate `analysis.scope` only. Scoped `--fn` runs are always lenient about environments and size their heap preflight from the scoped run (`scopedHeapBytes`). **Known difference:** when the global function owns an environment, closures it creates OUTSIDE the family can share that environment's slots (and be global-property call sites for a return annotation); the scoped run does not see them, so its text can differ from the whole-analysis slice -- on the construct corpus 7 of ~4200 functions (all in 3 fixtures: 430, 667, 87), each more conservative (e.g. `Reflect.apply(f, this, args)` kept instead of `f(args)`, fewer call sites in a return annotation). `wholeAnalysis: true` restores the old behaviour; `tests/gate/decompile/fn-fast-scoped-analysis.test.ts` pins identity everywhere else and the cost bound.

## D26 — Points-to edges are a SEPARATE index, and environment identity comes from the env graph
The `require(N)` dynamic-dispatch points-to pass (`src/artifact/points-to.ts`, spec 17 §14.4, spec 10 §2.2a) writes `index/calls-resolved.jsonl` instead of adding rows to `calls.jsonl`, and takes environment identity from the module's already-built `EnvGraph` instead of a decode-only `GetEnvironment`-level walk of its own.

**Separate index.** `calls.jsonl`'s primary key is `(caller, site-ordinal)`; a points-to row's site is a pc, not an ordinal, so folding the two would either invent an ordinal or overload `site` with two meanings. Keeping them apart also means every existing reader of the calls index (native index, secrets xref, `src/mcp/leads.ts`, every committed test) reads byte-identical content to what it read before, and an artifact written before the pass existed still loads (the file is optional on read). The merge happens at query time in `who-calls`/`calls-from`, where each recovered row carries `confidence: "points-to"` so it can never be mistaken for a direct edge.

**Env graph, not a private walk.** The brief for this pass asked for a decode-only scanner in the style of `object-tables.ts`/`template-injections.ts`. That idiom is right for the per-register lattice and is what the pass uses, but environment identity is a WHOLE-MODULE fixed point (`GetEnvironment` levels, `CreateEnvironment` parents, closure capture sites): `src/cfg/env-graph.ts` already computes it, it is already built for the artifact's own semantic walk (so it costs nothing here), and `EnvSlot.accesses` is the only place that knows every store to a slot bundle-wide — which is exactly the fact the soundness rule needs ("resolve a slot only when EVERY writer proved the same module"). A second, weaker implementation of the same analysis is precisely how a wrong edge gets emitted. The one thing the env graph does not give is stores whose environment it could not resolve (`EnvGraph.unresolved`); those are handled by refusing every slot INDEX such a store writes, module-wide.

## D27 — `object-literal`'s rung position, and which store opcodes are provably an own-property define
The `object-literal` rung (`docs/specs/passes/20-object-literal.md`, catalogue row 28) registers **between `optional-chain` and `jsx-recover`** — last but one in D23's structure-recovery block — and folds **only** stores whose bytecode opcode is an own-property define.

**Position.** `after: ["expr-rebuild", "global-access", "call-shape"]`: a store's value is a bare register until `expr-rebuild` has inlined the expression that produced it, so running earlier would rebuild `{x: r3, y: r2}` — no worse than the baseline, but no better either. `before: ["jsx-recover", "var-naming"]`: `jsx-recover` keys on the props **object** of an element-creation call, and a props object built by `NewObject` + stores is not an `object` node until this rung has made one, so the reverse order would leave every such element unrecovered; and D23 requires a structure-recovery rung to run while every register still carries its original bytecode identity, which this rung depends on twice over (it reads registers *and* the bytecode origin of the statements it deletes).

**Per-opcode equivalence.** `src/emit/lower.ts` lowers `PutNewOwnById`, `DefineOwnById`, `PutOwnByIndex`, `PutOwnBySlotIdx` **and** `PutById` to the very same JS AST node, `assign(member(rN, key), value)`. They are not the same program. Per the MIT-licensed Hermes repo's `BytecodeList.def` (never hermes-dec), the `PutNewOwn…`/`DefineOwn…`/`PutOwnBySlotIdx` family performs an own-property *define* — enumerable, writable, configurable, no prototype walk — which is exactly what a literal's `key: value` does. `PutById`/`PutByIdLoose`/`PutByIdStrict`/`TryPutById`/`PutByVal…` perform a full `[[Set]]`, which walks the prototype chain: with an accessor or a non-writable `a` installed on `Object.prototype`, `o = {}; o.a = v` runs the setter (or throws, in strict mode) and defines nothing, where `o = {a: v}` always creates an own data property. So `o = {}; o.a = v` is **not** foldable and the rung refuses it, even though it is the shape a reader would most like folded. (Briefly relaxed 2026-09-05 for a fresh object; restored by D27a.)

Telling them apart means reading the emitter's per-statement bytecode `Origin` stamp and mapping it back to an opcode. D12a forbids a pass from importing `src/emit` or `src/cfg`, so that lookup is **framework**: `originOf`/`opcodeAt` in `src/passes/ast.ts` (memoised offset->opcode index per `FunctionCfg`). A statement with no origin — one an earlier rung synthesised — is refused rather than guessed at. This is the first rung to consult bytecode provenance from stage B; the alternative, folding on printed shape alone, would have been a silent semantic change in exactly the pathological case the project's soundness rule exists for.

## D27a — 2026-11-10: `object-literal` never folds a `PutById`-family store (supersedes the 2026-09-05 `object-literal-putbyid` fold)
**Decision.** Only `PutOwn*`/`DefineOwn*` stores (define semantics, D27's `OWN_DEFINE`) fold a *new* key into a literal. `PutById`/`PutByIdLoose`/`PutByIdStrict`/`TryPutById` (assignment semantics: walk the prototype chain, run an inherited setter, respect an inherited non-writable property) into a key the object does not yet own stay as printed assignment statements, fresh object or not. **Provably sound exception, implemented:** a `PutById` into a key the literal already owns as a plain data property (a `NewObjectWithBuffer` placeholder — hermesc v84–v96 fill those with `PutById`, not `PutOwnBySlotIdx` — or an earlier fold of the same run) still folds: `OrdinarySet` finds the own writable data property first and only updates its value (OrdinarySetWithOwnDescriptor), no prototype walk, position kept; the object has not escaped, so nothing reconfigured it (the same argument as spec 20 §9.1 kind C). Refusing those too cost 3 IDENTICAL functions on rn-template v94 and moved ~25 literals' values out of the literal for no soundness gain.

**Why the 2026-09-05 fold was reversed.** That resolution (docs/BUGS.md `object-literal-putbyid`) folded a `PutById` on a fresh object as long as nothing *in the run* had an effect, arguing `OrdinarySet` then falls through to `CreateDataProperty`. The argument only holds if `Object.prototype` (or the literal's prototype) carries no accessor or non-writable property for the key, and code that ran **before the object existed** can install one; the decompiler cannot prove it did not (construct fixture `390-putbyid-fold-inherited-setter`: decompiled output printed `1 a,extra` instead of `proto-set 2 1 a`). The printed assignment is also the faithful form: it recompiles to the same `PutById`, so the round-trip loses nothing. Readability cost: those keys print as `o.k = v;` after the literal instead of inside it.

**Second allowed exception, not implemented.** A store is provably a define when the object has no prototype chain (`{__proto__: null, ...}`): `[[Set]]` on an own-absent key then defines a data property. That object is not built by D27's fresh-object opcodes, so the rung never sees it today; it may fold that case only, with its own fixture.

**Rejected.** Keeping the fold behind a whole-program "nothing touches `Object.prototype`" analysis: any `Object.defineProperty`/polyfill/dynamic property write in any module defeats it, it is not local to the rung, and the gain is cosmetic.

## D28 — Graph view: React Flow + dagre, and scale is answered by the contract, not the renderer
The pick is **React Flow (`@xyflow/react`, MIT) + `@dagrejs/dagre` (MIT)**,
pinned exactly in `ui/package.json` — spec 20 §2.4's own recommendation.
**elkjs is rejected**: EPL-2.0 is a weak copyleft and the tree stays cleanly
MIT-compatible; nicer layered routing is not worth the licence class.

The load-bearing half of this decision is that **scale is handled by the
contract**: spec 19 §4 and spec 17 §14 serve neighbourhoods only (a function
and its direct callers/callees, a module and its direct edges) and cut
`module-graph` entirely, so the UI never draws the whole module graph at
once. That makes a mid-weight SVG/DOM renderer correct and WebGL (sigma.js)
unnecessary. If a low-hundreds-node neighbourhood ever stutters, the answer is
level-of-detail and node collapsing — both specified in spec 25 §5 — before
reaching for a different renderer. A whole-graph view would reopen this
decision, and would need its own spec first.


## D29 — The Stage-3 UI is built to specs 19–21, not to the MVP spec; their recommendations are ratified
This decision ratifies the **recommendations** of the three investigations
that spec 22 had only defaulted past for the MVP:

- **spec 19 §3 Option A** — a local web app served by one Node process over a
  thin HTTP/JSON projection of `McpResources`/`McpTools`, with the six-layer
  test stack of §2. The wire is **HTTP/JSON**, not MCP (Option D); `ui/src/api.ts`
  is one table, so the MCP-as-wire option stays swappable. Co-hosting the MCP
  binding in the same process is deferred, not adopted.
- **spec 20 §3 stack** — React 19 + Vite, Radix, Tailwind-as-token-plumbing,
  CodeMirror 6, React Flow + dagre (D28), TanStack Table + Virtual,
  react-resizable-panels, Playwright. Two substitutions made during the MVP are
  ratified as built rather than reversed: **no shadcn/ui** (Radix primitives
  plus a hand-rolled `ui/src/components/primitives.tsx`, which already is
  "components as source you own"), and **no react-arborist** (TanStack Virtual
  plus own tree state, which spec 20 §2.5 itself allows). Token format is
  `ui/theme.json` → preset JSON → CSS vars → Tailwind `@theme inline` — a
  superset of spec 20 §4.4's "Tailwind config is the token layer", because it
  is runtime-switchable and gate-lintable. The token lint is a **hard** gate
  failure, as it already is.
- **spec 21 §3** — the append-only `log/` is the change feed and the in-process
  `wrote(seq, shardIds)` bus is a zero-latency doorbell over it (never a
  replacement); worktrees (or scratch copies) for `recompile_edit` sandboxes and
  version comparison only, never for annotations/findings, which spec 18 §7
  already made contention-free.


The build plan that executes this decision is **`docs/specs/26-ui-full-ide.md`**
(ten landings; contract-affecting first, then the token layer, then
user-visible value, then the missing test layers, then the heavy/risky, then
workspace polish). Spec 22's §1 table of MVP defaults is retired by it row by
row (spec 26 §1).

## D30 — The listing is a viewer: selection is a token, text entry only in a write dialog
Ratified for the whole UI, not just the centre pane:

1. **No caret anywhere a listing is shown.** Read-only is not enough — a
   painted caret is a promise the pane cannot keep. `drawSelection` is not
   installed and `.cm-cursor` is hidden (`ui/src/listing/cm-theme.ts`).
   Browser text selection (drag, Cmd-A, copy) stays.
2. **The unit of selection is a token**, not a character offset: identifier,
   definition, property, keyword, string, number, comment, punctuation
   (`ui/src/listing/token.ts`, CodeMirror-free so the classification can be
   reasoned about and tested without an editor). One click = one
   `select`.
3. **Navigation must resolve before it moves.** Double-click activates the
   token only when it is name-like *and* a symbol source resolves it (the
   file view's own function ranges, the emitter's `_fn<n>` convention, this
   module's names, then `GET /api/search/functions`). Anything else flashes
   "no target" and leaves the selection where it is. A pane may never
   navigate to a function id it has not resolved — that is what produced a
   blank listing.
4. **Text entry lives in a write dialog, never in the listing.** An edit
   mode exists only where a write tool exists (`annotate.rename`,
   `annotate.comment`); it validates before commit
   (`validateIdentifierName`: JS identifier syntax, not a reserved word,
   not `undefined`/`arguments`/`eval`) and shows the affected-reference
   count. hbc2js is not building a general text editor over decompiled
   output — the artifact is the source of truth and every change to it is a
   logged, hash-locked write.

## D31 — `recompile_edit`'s sandbox defaults to a temp copy, and the attended-only rule is enforced at the route
1. **Default `kind: "copy"`** (a `mkdtemp` directory), not a git worktree.
   `recompile_edit` is a single-file patch — one function's source, one
   `hermesc` call — which is exactly the case spec 21 §2.4 says "a plain
   scratch directory may suffice" for. A worktree earns its keep when the
   experiment needs the whole tree and git's diff, which this one does not,
   and requiring one would break the common deployment where the `.hbcproj`
   sits next to an APK outside any git checkout. `kind: "worktree"` is
   implemented and tested alongside it, selectable per request, and it
   **errors rather than degrading to a copy** when there is no checkout: a
   caller who asked for git's diff must never be told it got one.
2. **The attended-only rule is a route-level refusal**, not a log audit.
   `POST /api/tools/recompile-edit` answers 403 for a worker provenance
   (`source: "llm"`, or `who` starting `worker:`) before a sandbox exists,
   because spec 23 §7's rule ("no worker may call it unattended") is about
   what may *run*, and a check that happens after the binary exists is not
   that rule. The UI's two-step confirm is the second, independent half.
3. **The recompiled artifact outlives the sandbox.** `outputPath` stays in
   `McpTools`' own scratch dir. The sandbox holds the speculative *source*
   (spec 21 §2.1's actual argument); tearing down the artifact the caller was
   just told to inspect would hand back a dead path.

## D32 — Native-side spec 27 §L9: three deferred capabilities, refused rather than half-built
Ratifies spec 27 §L9's documented futures as the standing decision, so a
later investigation does not re-litigate why these three are out rather than
half-implemented:

1. **iOS Mach-O / `RCT_EXPORT_MODULE` / `RCT_EXPORT_METHOD` is deferred
   entirely.** iOS native-module registration compiles into a Mach-O binary
   via ObjC macros, not DEX; recovering method *names* is tractable from the
   `__DATA` section's ObjC metadata, but recovering *behaviour* is full
   binary RE, a different project. Android stays the sole donor
   until a spec is written for the iOS half specifically.
2. **A DEX method-body reader is scoped as its own future spec, not folded
   into L1.** L1's `src/native/dex.ts` deliberately does not decode method
   bodies (~230 opcodes) — it resolves `getName`/`BuildConfig` constants
   and simple constant flows only via the optional `baksmali` oracle
   (`docs/TOOLCHAIN.md`). A minimal own-parser body reader closes that gap
   for the core (no-JVM) path, but only gets written when a concrete need arises for
   a value no oracle can supply — premature otherwise.
3. **Resynthesis of custom native behaviour is refused, not deferred.**
   Turning a recovered smali method body into target-platform source
   (Kotlin -> Swift) is code translation, not ingestion — spec 27 §1's only
   true entropy gap. L8 ships the interface *skeleton* (signatures +
   `RESYNTHESIZE.md` evidence) and stops there; hbc2js never emits a
   fabricated method body, and automated body translation, if it ever
   happens, is LLM-assisted work outside this tool's truth-preserving
   contract (spec 27 §4, spec 10 §4).

No code changes; this entry exists so `docs/specs/27-native-side.md` §L9's
text has a `docs/DECISIONS.md` cross-reference per this repo's own
convention (every landing's decision gets one).

## D33 — A long ui-server scan yields the event loop; it does not get a worker, and it does not get an index
Three shapes were on the table for `GET /api/search/source`, which froze the
whole server for tens of seconds on a large bundle.

1. **A `node:worker_threads` worker**, the pattern `/api/segregation` and
   `/api/leads` already use. Rejected for search: those computes take one
   input (`artifactDir`) and are cached forever after, so paying an
   `ArtifactService` rebuild per compute is fine. A search is per-QUERY, so
   the rebuild (seconds) would be paid on every keystroke, and the worker
   would answer without the caller's overlay — a renamed function would
   match on its pre-rename text. The worker pattern stays right for the
   whole-artifact, cache-once computes; it is wrong for per-query reads.
2. **A persisted source-text index in the project DB.** Not needed, on the
   numbers: the scan was slow because it re-read each module file once per
   function it owns and called `artifact.fn(fn)` (O(native rows) + an
   overlay query) per function, not because grepping the text is expensive.
   Reading each module once and taking the cheap `listRanges` rows took the
   rn-template fixture (4,199 fns) from 5,349 ms to 132 ms for `q=function`
   — a 40x cut with no new store, no schema change and nothing to
   invalidate. An index would buy the next order of magnitude and cost a write
   path, an invalidation rule and a migration; it is not worth it until a
   measurement says a ~2 s scan is the bottleneck. Revisit with numbers.
3. **Yield the event loop** (chosen). A scan is written ONCE as a generator
   that `yield`s between units of work (`src/incremental.ts`); `drainSync`
   runs it straight through for CLI/MCP callers and `drainAsync` hands the
   loop back every 8 ms for the ui-server. One implementation, so the two
   drains cannot disagree; the guarantee is independent of how big the
   bundle is, which the 40x speed-up alone would not be.

Corollary on `limit`: push it into the scan where the answer allows it and
say so when it changes what `total` means. `search/source` stops as soon as
the page plus one row is filled and marks the page `partial: true` (`total`
is then a lower bound). `template-injections` does NOT push `limit` down —
its rows are ranked, so the top `limit` of them is only known after every
function has been scanned; pushing it down would change the answer rather
than its cost. A cheaper answer is never worth a wrong one.


## D34 — A readability job that emits runs in a worker thread, and the worker never opens the project DB
`WorkerRunner.runReadabilityJob` called `suggestNames` in-process, on the
ui-server's single event loop. `loadAnalysis` had already been made async,
cached and pool-backed (P-62/P-63), but everything after it is one
synchronous main-thread burst: `rawFrameBodies` re-runs `emitModule` over the
whole bundle, and `nameableTargets` then calls `NameService.render({fn})` --
another whole-module emit -- once per nameable register. Measured 55.8 s of
uninterrupted main-thread work for a single `{fn:0}` job over
`tests/fixtures/bundles/rn-template-0.72/index.android.hbc` with the offline
`heuristic` backend; during it a concurrent `GET /api/modules` does not merely
answer late, the socket is reset. That is the mechanism behind
`ui/e2e/recompile.spec.ts` timing out right after `ui/e2e/readability.spec.ts`
enqueues a job.

**Chosen: a worker thread (Option A), not the generator drain
(Option B).** Option B is the `searchSourceAsync` precedent and it is the
right shape for a scan, but the cost here is inside `emitModule`, which is not
a generator and whose consumers (`NameService`, `listNameable`, `runNamePass`)
are all synchronous over its result. Converting it would mean rewriting the
emitter as `Steps<T>` across `src/emit`, and the per-nameable `render({fn})`
call would still be one indivisible whole-module emit -- the stall would be
bounded by a whole render, not by one function. `src/workers/leads-worker.ts`
already set the worker-thread precedent for exactly this shape of compute
(one input path, plain-JSON result).

**The worker rebuilds the context; it is never sent one.** A
`ReadabilityContext` carries a live `DatabaseSync` handle and a
`WorkerBackend` instance, neither structured-clone-safe. The worker receives
`{hbcPath, projectDir, treeDir, backendId, overlayPath, who, surface, args}`
and rebuilds the backend through `backendForId` -- spec 28 section 9.1's one
id-to-constructor map -- so it is the same object the main thread would have
built. A context with no `backendId` (a test's own `FakeBackend`), with a
wired `evaluator` (a live function), or on the `replay` backend (its recording
path does not travel) keeps the in-process path unchanged.

**Spec 18 sections 5-6 hold because the worker opens NO project
connection.** The spec-18 log is hash-chained: an appender reads the previous
entry's hash and then appends, which is not atomic across two connections, so
a second writer could fork the chain and make `hbcproj verify --full` fail.
The worker builds its context with an in-memory placeholder handle, which is
sound precisely because `suggestNames` touches `ctx.db` nowhere: P-59 put name
proposals in the per-project name-overlay sidecar, not in `readability_tx`
(`suggest_names`'s `txIds` is documented as always empty). If a future
`suggestNames` ever reads the project DB it fails loudly on an empty schema
instead of silently becoming a second writer.

**Therefore only `readability-suggest-names` moved.**
`readability-rewrite-function` and `readability-combine-files` go through
`recordTransaction` -- DB transaction, then shard, then hash-chained log --
and moving them would need exactly the second writer this decision refuses.
They stay on the main thread and their own stall is a tracked bug
(docs/BUGS.md, 2026-09-13 row): the honest fix is to
split compute from commit in `src/readability/surfaces.ts` so the worker
returns a `ReadabilityTransaction` the main thread commits, which is a
surfaces-API change, not a worker change.

`HBC2JS_READABILITY_INPROCESS=1` forces the old path. It exists so a test can
run both and prove they produce the same job result and the same overlay
sidecar; it is not a supported production switch.

**Follow-up (P-65): the two transaction kinds go off-thread as compute/commit.**
`readability-rewrite-function` and `readability-combine-files` end in
`recordTransaction`, so the worker cannot run them whole (a second writer could
fork the hash-chained log). `src/readability/surfaces.ts` therefore splits each
into a compute half (`computeRewriteFunction`, `computeFileOp`: backend call,
equivalence gates, no DB, no tree write) returning a structured-clone-safe plan,
and a commit half (`commitRewriteFunction`, `commitFileOp`) that `WorkerRunner`
runs on the main thread. The worker has no project connection, so the log
origins `traceFile` would read are resolved on the main thread and handed over
as `tracedOrigins`. A context with a live `oracle`/`functionOracle`/`evaluator`
stays in-process, as before. The in-process path is compute-then-commit, so
`rewriteFunction`/`fileOp` behave identically for the UI, MCP and CLI callers.

## D35 — Export's offline bundle check targets the installed babel preset; the tree keeps the original toolchain names

An export of an app older than the pinned toolchain (RN 0.72 names
`metro-react-native-babel-preset`) still has to bundle offline in the gate. The
check redirects Metro's `babelTransformerPath` to a wrapper over the installed
`@react-native/metro-babel-transformer`; the exported tree is not modified and
no `--toolchain` flag exists. Rejected: a second pinned toolchain per RN minor.
See spec 29 §4.6.

## D36 — "Boots" is proved headless, against the original as control; the emulator is not a rung

An exported tree boots when, under the Hermes VM and spec 31's recording stub
host with the same seed, it produces the same **boot projection** as the
original. The projection is the factory enter/exit sequence keyed by original
module id, the `registerComponent` keys, and the native calls made inside
factories. Phase B2 also drives `runApplication` and compares the Fabric
view-name sequence up to a virtual-clock horizon. The export side is compiled
with `hermesc` after the prelude is prepended. An export throw is DIVERGENT. An
original throw is INCONCLUSIVE (a stub gap). Rejected: an emulator/adb boot,
even as an optional rung. No gate node has a device, and a second definition of
"boots" would go stale. The device tool (spec 30) stays a manual viewer. See
spec 33.

- **Default readability naming model is Sonnet (2026-11-09).** `DEFAULT_MODEL_ALIAS` in `src/readability/types.ts` is the one source of truth (claude-cli alias, agent driver; HTTP backend uses the matching id). Measured on the held-out app: sonnet 75% vs haiku 53% lenient accuracy and fewer tokens per named binding. Override: `--model`/`HBC2JS_LLM_MODEL=haiku`. See docs/READABILITY.md.

## D37 — Accepted difference: inline-emitted code calls built-ins that the program can replace
Some emitted code calls built-ins by their global name at the point of use: `Reflect.apply` for calls, `Object.defineProperty` for object-literal getters and computed keys, `Object.setPrototypeOf` for a `__proto__:` literal, and `Object.create` in the class-constructor fallback body. The VM performs these operations internally. So a program that *replaces* one of these globals before the decompiled code runs sees its replacement called by the output, where the original never calls it. The runtime helpers already capture their built-ins at load (fixture 220); inline code does not.
Decision (12-14, a JS-semantics call delegated by the owner): **accept and document; do not change the output.** Printing captured aliases everywhere (`const $defineProperty = Object.defineProperty` and so on) would change most output and hurt readability, to protect against something real apps rarely do before startup. It is the same class as the accepted async difference: a program that monkeypatches `Promise.prototype.then` sees the async driver call it where native `await` does not (docs/design-async-recovery.md).
Revisit if a real target's startup code replaces one of these globals (check with `find-string` for `Object.defineProperty =` and similar assignments before trusting an equivalence result on such an app).
Repro (from the 12-14 miscompile hunt; run the original and the decompiled program under the equivalence harness and compare the traces; the decompiled trace gains `user ...` lines):
```js
var oc = Object.create, odp = Object.defineProperty, osp = Object.setPrototypeOf, ra = Reflect.apply;
Object.create = function(){ print('user Object.create'); return oc.apply(null, arguments); };
Object.defineProperty = function(o,k,d){ print('user defineProperty', String(k)); return odp(o,k,d); };
Object.setPrototypeOf = function(o,p){ print('user setPrototypeOf'); return osp(o,p); };
Reflect.apply = function(f,t,a){ print('user Reflect.apply'); return ra(f,t,a); };
class A { constructor(){ this.a = 1; } m(){ return 'm'; } get g(){ return 'g'; } }
class B extends A { constructor(){ super(); this.b = 2; } m(){ return 'B' + super.m(); } }
var b = new B(); print(b.a, b.b, b.m(), b.g);
var o = { get x(){ return 1; }, __proto__: { y: 2 }, ['k'+1]: 3 }; print(o.x, o.y, o.k1);
function f(){ return arguments.length; } print(f.apply(null, [1,2]), f(...[1,2,3]));
```

## D38 — VM devirtualization (backlog)
Recover programs protected by virtualization obfuscation (custom bytecode plus an interpreter loop) as readable JavaScript. The ISA is discovered from the interpreter's handlers, the custom bytecode is lifted into hbc2js IR, the existing ladder and emitter are reused, and each recovered function is checked with `equiv` against the protected original. JavaScript VMs come first (plain JS and Hermes-compiled). Native-code VMs are a later generalisation, possibly via a generated SLEIGH spec. Starts after the readability ladder reaches the top. Data is public or synthetic for anything published; local-collection scans stay in `local/`. Research notes, prior art, the gap analysis and the phase plan are in [`docs/specs/vm-devirt/00-RESEARCH.md`](specs/vm-devirt/00-RESEARCH.md). Phase 0 (survey verification) comes before any code.
