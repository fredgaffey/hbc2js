# `hbc2js deps` — npm dependency extraction

Implements D17/D17a/D17b (`docs/DECISIONS.md`). Identifies which npm
packages are inside a compiled Metro/Hermes bundle (or an `.apk` containing
one), using bytecode fingerprinting first and evidence-scored guessing
second — never by executing any package's code.

## Usage

```sh
hbc2js deps <bundle.hbc|app.apk> [--out <dir>] [--confirm] [--confirm-cache] [--online] [--offline] \
  [--sigdb <dir>] [--no-shared-db] [--min-instr <n>] [--json] [--exhaustive]
```

- `<bundle.hbc|app.apk>` — a compiled Hermes bundle, or an Android APK
  containing one at the usual `assets/index.android.bundle` (or
  `assets/*.hbc`) path. Plain-JS (non-Hermes) bundles are not implemented
  yet (D18 — a future frontend); the CLI reports a clear error rather than
  guessing.
- `--out <dir>` — the decompile-project output directory. When at least one
  dependency is confirmed with confidence, `<dir>/package.json` is written
  (merged into an existing one) with a `dependencies` map. The project-local
  signature DB also lives under here: `<dir>/.hbc2js/sigdb/`. When the input
  is an `.apk`, this single flag also drives the native side end to end
  (spec 27 §L9, closing the §L8 gap): the APK's native tables are ingested
  into `<dir>/native/*.jsonl` (the same `ingestNative`/`buildNativeTables`
  reader `check-native` verifies — see `docs/TOOLCHAIN.md`), then the L8
  reconstruction hook reads those tables straight back out and writes
  `<dir>/.env`, folds native-only dependencies into `<dir>/package.json`,
  and emits one `<dir>/native-todo/<Module>/` interface-skeleton stub per
  first-party native module. A bare `.hbc` input is unchanged: no
  `<dir>/native/` directory is written, and the reconstruction hook is a
  silent no-op. Re-running `deps <apk> --out <dir>` is idempotent, and a
  native-ingestion problem is reported to stderr without failing the
  JS-side run (native is optional-by-construction — spec 27 §1.4).
- `--confirm` — run the npm confirm stage (§4 below). Requires network; implies `--online`.
- `--confirm-cache` — also write `--confirm`-built signatures into the user
  cache, which later runs read. Off by default (corpus-confirm-precision).
- `--online` — allow the npm registry search fallback (network). Off by
  default since 2026-11-26: with neither `--online` nor `--confirm`, `deps`
  makes no network request.
- `--offline` — no network at all, even with `--online` or `--confirm`; the
  match and guess stages still run against whatever signature DB is
  reachable locally. This is the default without `--online`/`--confirm`.
- `--sigdb <dir>` — override the project-local DB directory outright
  (instead of `<out>/.hbc2js/sigdb`). It keeps the layer name `project`
  (dedup priority and report `layer` fields unchanged) but is marked
  `filterable` in `resolveDbLayers`, so it honours the evidence-directed
  candidate filter like the user/shared layers (SIGDB1: a 27 GB bulk DB given
  here previously loaded every file and exhausted the heap). The default
  `<out>/.hbc2js/sigdb` project layer, being this project's own small
  `--confirm` output, still loads in full.
- `--no-shared-db` — don't consult `tools/pkgsig/db` (this repo's starter
  set); useful to measure how much this task's own curated data is doing.
- `--min-instr <n>` — FLIRT-style minimum-instruction floor before a
  function hash is trusted at all (default 8, per
  `docs/PACKAGE-SIGNATURES.md` §2.4).
- `--json` — machine-readable `DepsReport` (see `src/deps/report.ts`) on
  stdout instead of the human table.
- `--exhaustive` — score every signature file in every DB layer (the only
  behaviour before QUEUE item 22a). Default is now **evidence-directed**
  matching — see "Evidence-directed matching" below.

## Pipeline

1. **Module inventory** (`src/deps/inventory.ts`, `src/deps/dscan.ts`):
   parse the bytecode (never decompile it) and find every
   `__d(factory, id, deps)` registration structurally, by pattern-matching
   the `global` function's own decoded instructions. This recovers, for
   every Metro module: its factory function index, local numeric module id,
   ordered dependency-id array, nested closures, and the full set of
   string-literal constants used anywhere in the module — all for free,
   before any signature lookup.
   The registration global may carry a `__METRO_GLOBAL_PREFIX__`
   (`<prefix>__d`), and the two-argument `__d(factory, id)` form is
   accepted with unknown deps. When the `global` function registers
   nothing, the functions it creates directly are scanned too (one
   level): this finds bundles whose body is wrapped in an IIFE and lazy
   definers that switch on a module id (corpus-B4). When `__d` finds
   nothing and the string table names a `webpackChunk` global, a second
   scanner (`src/deps/wscan.ts`, docs/specs/32-webpack-inventory.md)
   reads Re.Pack/webpack module objects: an integer-keyed object literal
   whose every by-index entry is a closure. Each entry is a module, with
   the key as its id and the numeric calls through the factory's third
   parameter (`__webpack_require__`) as its deps. The inventory's
   `bundleKind` is `metro`, `webpack` or `none`. Scope-hoisted bundles
   with no module system still report `totalModules: 0`.
   For an APK, every Hermes bundle is inventoried
   (`src/deps/bundles.ts`). Webpack bundles of one HBC version (a main
   bundle and its `*.chunk.bundle` files, which share one module-id
   space) are merged into one inventory. Metro bundles are kept apart,
   because each has its own ids. The group with the most modules is
   analysed (ties go to more bytes). When there is more than one bundle,
   the report's `bundles` field lists each with its kind and module count.
2. **Match** (`src/deps/match.ts`, `src/deps/db.ts`): score every signature
   DB entry (across the three layers below) against the target's own
   per-function exact/fuzzy/string-set hashes and per-module factory hashes.
   Confidence tiers (`docs/PACKAGE-SIGNATURES.md` §5.4):

   | Tier | Condition |
   |---|---|
   | High | `moduleExactHits >= 3` (`STRONG_MODULE_HIT_COUNT`); or, for packages with **≥3 non-baseline hashed modules** (`TINY_PACKAGE_MODULE_TOTAL`), `moduleExactHits >= 2` **and** module coverage ≥5% **and** overall exact-function coverage ≥10%; or, for **tiny** packages (<3 modules), ≥5 exact-matched functions totalling ≥150 instructions; or, for tiny packages, an exact-matched module factory of ≥`minInstr` instructions **and** ≥50% exact-function coverage (`TINY_PACKAGE_MIN_EXACT_COVERAGE`, corpus-recall-bar); or overall exact-function coverage ≥90% (any package size) |
   | Medium | overall fuzzy coverage ≥50%, or exactly 1–2 module-exact hits |
   | Low | any exact/fuzzy hit at all, below Medium's floor |
   | None | zero hits after the `--min-instr` floor |

   **Cross-package hash ambiguity (2026-08-31, §6.7 below).** Every exact
   hit counted above (`exactHits`, `moduleExactHits`) must also be
   *unambiguous*: a hash claimed by **≥20 distinct non-baseline package
   names** anywhere in the loaded DB is excluded from every package's own
   count, full stop — shared evidence that broad is not proof for any one
   claimant. Found necessary only once the 32,708-signature bulk DB (D17c)
   was layered in: whole families of npm packages that share near-identical
   generated boilerplate (the `ljharb` ES-shim family — `is-weakref`,
   `is-finalizationregistry`, `hasown`, `is-data-descriptor`, ... — plus, more
   pervasively, Babel's own runtime helpers, byte-identical across a huge
   fraction of all Babel/TS-compiled npm packages) independently reached
   "high" off dozens of hits that, on inspection, every sibling package
   claimed identically, producing many simultaneous false "confirmed"
   dependencies. The threshold is 20, not
   a smaller number: a real, *legitimate* multi-package dependency chain
   (Metro has no export-level tree-shaking, so `@react-navigation/stack`'s
   own signature genuinely still contains code shared with
   `react-native-gesture-handler`/`react-native-reanimated`/
   `react-native-safe-area-context`/`@react-navigation/native`, all real
   dependencies bundled together) measured up to 7 distinct package names
   sharing one hash even in the small curated starter DB alone — an earlier
   cutoff of 3 was tried and destroyed that real signature entirely
   (`moduleExactHits` 292→0, tier high→low, on a dependency
   `react-navigation-example`'s own ground truth confirms is present). 20
   sits clear of both measured populations: comfortably above the largest
   legitimate chain found (7), far below the smallest measured
   boilerplate-family collision (55, measured on the bulk DB).

   **Threshold rationale (2026-08-30 tightening, `src/deps/match.ts`,
   `docs/PACKAGE-SIGNATURES.md` §6.6).** The pre-fix "high" rule
   (`moduleExactHits >= 1 && moduleCoverage >= 5%`) let a package with very
   few total modules reach "high" off a **single** coincidentally-matching
   module — measured live on `react-navigation-example-0.85.3` with the
   fixed bulk signature DB layered in: `js-md5` (2 total modules) hit 1/2 =
   50% coverage, `@emotion/react` (16–17 total modules) hit 1/16 ≈ 6%, both
   comfortably over the old flat 5% floor from one lone hash collision
   (FLIRT's classic single-collision risk, §1.2/§3.4). The fix requires
   **independent, multi-hit evidence, sized to the package**:
   - `STRONG_MODULE_HIT_COUNT = 3` — three or more independently-matching
     modules is strong evidence regardless of package size (unchanged).
   - `MIN_MODULE_HITS_FOR_COVERAGE_PATH = 2`, `MIN_MODULE_COVERAGE = 0.05`,
     `MIN_EXACT_FUNCTION_COVERAGE_FOR_COVERAGE_PATH = 0.10` — the
     percentage-of-modules path now needs *two* independent module hits,
     never one, **and** a non-trivial slice of the package's own function
     set (not just its module count) to have matched. Raising the hit floor
     from 1 to 2 alone eliminates both measured false positives (each had
     exactly 1 module hit); the function-coverage leg is defense in depth
     against a similar two-hit coincidence in a function-rich package.
   - `TINY_PACKAGE_MODULE_TOTAL = 3` — below this many total hashed modules,
     the percentage-of-modules path is disabled outright: a percentage of 1
     or 2 modules isn't statistically meaningful. Tiny packages instead need
     `MIN_TINY_PACKAGE_EXACT_FUNCTION_HITS = 5` exact-matched functions
     totalling `MIN_TINY_PACKAGE_EXACT_FUNCTION_INSTR = 150` instructions —
     several sizeable functions matching exactly is not plausibly a
     coincidence, whereas one is — or `HIGH_EXACT_FUNCTION_COVERAGE = 0.9`
     (near-total package match, any size). `tests/gate/deps/match.test.ts`
     has both the two regression cases (js-md5/@emotion don't reach "high"
     off their real, single-hit collision) and two positive controls (the
     same two packages, given genuine multi-hit/broad-coverage evidence,
     still do) — see `tests/fixtures/sigdb/tiny-package-collision/` for the
     real signature files the collision was reproduced from.

   Per-module ownership is by exact factory hash, falling back to the
   factory's fuzzy hash **and** full string set together (≥8 instructions
   and ≥1 string, or ≥16 instructions; keys claimed by more than one real
   package never attribute) — this is what survives `hermesc -g`'s
   different register allocation (`ownerBasis` records which). Debug-only
   instructions (`AsyncBreakCheck`, `Debugger`) are elided from every hash.

   **Version-tolerant matching: the `fuzzy-only` tier (2026-08-31, issue
   #14/F1).** The two ownership bases above both still require the module's
   exact hash (or its fuzzy hash + full string set) to appear in the DB
   verbatim — brittle against version drift, since a signature DB rarely
   has the *exact* library version an app shipped (D17c's bulk DB has
   `react-native` at 0.70.6/0.72.8/0.76.5 for HBC96, for example, never a version the app may actually ship). `ownerBasis` gets a third value, `"fuzzy-only"`: a module whose
   factory has **no** exact or fuzzy+strings match falls back to its bare
   opcode-sequence (fuzzy) hash *alone* — most of a library's functions
   don't change source between adjacent minor/patch versions, so their
   mnemonic sequence (every operand, including string/bigint content,
   already stripped) is often identical even when the exact hash and string
   set are not. Far more collision-prone than the other two bases (stripping
   every literal throws away the strongest disambiguating signal), so it
   carries two independent safeguards:
   1. **Package-level trust gate** — only from a package whose own score
      already reached medium/high confidence some other way (real exact-hash
      evidence, or broad fuzzy coverage); an isolated fuzzy collision from a
      package with zero other evidence never attributes a module by itself.
   2. **Size floor** — a factory below `MIN_FUZZY_ONLY_FACTORY_INSTR` (24)
      instructions is never trusted this way, larger than the fuzzy+strings
      fallback's own 16-instruction floor since there is no string-set
      corroboration to lean on.

   A key claimed by more than one distinct non-baseline package is still
   never trusted, exactly like `fuzzy+strings`. This tier is *not* headlined
   as separately from "matched" in `attribution` (both feed
   `matchedInstrWeight`/`matchedModules` alike — see the by-weight metric
   below), but `attribution.matchedInstrWeightByBasis` breaks the weight out
   by basis so a report can see how much of "matched" rests on it.

   Only **High**-tier, non-baseline matches are reported as `confirmedDeps`.
   `react-foundation`/`react-native-foundation` (baseline artifacts that
   exist to be *subtracted* from other packages' signatures, never real npm
   packages themselves) are aliased back to `react`/`react-native` when no
   separate non-baseline file exists for that HBC version —
   `metro-toolchain-empty` has no npm equivalent and is dropped entirely.

3. **Guess** (`src/deps/guess.ts`, `src/deps/native-modules.ts`,
   `src/deps/apk.ts`): for every module the match stage left unattributed,
   collect weighted evidence:

   | Clue | Weight | Notes |
   |---|---|---|
   | `NativeModules.X`/`TurboModuleRegistry.get('X')` name, found as a string constant | 0.75 | Near-unique — curated in `native-modules.ts`. Version-independent, unlike a hash: this is often the *only* signal that still works once an app's actual library version has drifted from the signature DB's pinned version. |
   | Known third-party SDK URL/API host | 0.40 | e.g. `api.stripe.com` -> `@stripe/stripe-react-native` |
   | Package-name string literal (curated name, `native-modules.ts`/host-map values) | 0.30 | A bare match (`"react-native-gesture-handler"` as a whole string) carries no version and, alone, is too generic to report (any code can contain a popular package's name). A `name@version`-shaped single literal (`"react-native-gesture-handler@2.14.0"`) carries a version and is the stronger, self-corroborating form — see the `hint` tier below. |
   | APK evidence (manifest permission, bundled `.so` name, asset file) | 0.20 | Only available for `.apk` input |
   | Dependency-edge propagation | up to 0.50, `0.2 * identified-dep-count` | Only fires when depOwners agree unanimously **and** either ≥2 deps are identified or ≥50% of the module's declared deps are — a single coincidental hit is deliberately not enough (this threshold was tightened after an early version attributed thousands of an app's own modules to "react-foundation" off a 1-in-7 dependency coincidence). Baseline-package owners never seed this clue. |
   | npm registry search fallback | 0.15 per hit | Network, opt-in (`--online` or `--confirm`); only tried when there's a name lead (a native-module-derived guess or a package-name-shaped string) |

   Guessed candidates are aggregated per package (not per module) in the
   report, and pass the precision rules in `src/deps/report.ts`
   before being listed: a low-tier DB score is not evidence, a medium one
   counts only with an exact hit, anything reported needs ≥2 independent
   evidence kinds and confidence ≥0.5, npm-search never stands alone, and a
   package the DB scored explicitly negative (a signature at this HBC
   version with no exact function or module hit) is vetoed. What was
   weighed and dropped is in `suppressedGuesses` (`--json`). Anything already in `confirmedDeps` is excluded from the guessed
   list.

   **`hint` tier.**
   The ≥2-independent-kinds rule above correctly kills the false positives
   F1 found, but it also throws out every module whose *only* evidence is a
   single, highly specific clue — the common case once an app's actual
   library version has drifted far enough from the signature DB that no
   second corroborating hit ever fires (most third-party dependencies show up as exactly one native-module
   name and nothing else). `src/deps/report.ts` now files a
   single-evidence-kind candidate as a `hint` — a new `DepsReport.hintedDeps`
   array, `src/deps/types.ts`'s `DepTier` — instead of silently suppressing
   it, but **only** when that one kind is high-specificity
   (`isHintEligibleEvidence`, `src/deps/guess.ts`): a curated native-module
   name, a curated API-host constant, or a package-name string literal that
   itself carries a version (the versioned row above). A bare package-name
   string with no version, an APK hint, a dependency-edge, or an npm-search
   hit are explicitly **not** eligible alone — those stay suppressed exactly
   as before, since none of them individually rules out coincidence the way
   a curated name/host/versioned-string match does. A `hint` is reported for
   visibility only: never merged into `package.json` (`packageJsonDependencies`
   only ever reads `confirmedDeps`), never counted in
   `attribution.percentAttributed`, and vetoed the same way a guess is if
   the DB scored the package explicitly negative or it's already confirmed.
   `tools/deps-truth.mjs` scores hint precision separately from guessed
   (`s.hinted`) — reported, not gated, same as guessed-tier precision,
   except on `rn-template-0.72` where `tests/gate/deps/truth.test.ts`
   asserts zero hint false positives (that fixture has no third-party
   dependencies at all, so any hint there would be one).

   Measured 2026-08-30 (offline, shared DB only — adding this tier changes
   *only* which suppressed candidates move to `hintedDeps`; `confirmedDeps`
   and `guessedDeps` are byte-identical before/after on both fixtures below,
   verified directly against a pre-hint-tier copy of `report.ts`, satisfying
   the D17d gate):

   **Probe gate (0.1.2, `src/deps/optional-probes.ts`).** Libraries feature-detect
   their optional peers (`TurboModuleRegistry.get("RNEdgeToEdge") != null`,
   `UIManager.getViewManagerConfig("RNCMaskedView")`, `globalThis.expo?.modules?.
   ExpoFontLoader`), so the string is in the bundle whether or not the peer is
   installed. A bare RN 0.88 app with no Expo at all produced `expo`, `expo-asset`,
   `expo-constants`, `expo-font`, `react-native-edge-to-edge` and
   `@react-native-masked-view/masked-view` hints this way. Rules: every `expo` /
   `expo-*` guess or hint needs `DepsReport.expoRuntime` (expo-modules-core itself in the
   bundle: the `__expo_module_name__` marker, the `ExpoModulesCore` TurboModule, or
   its index exports `requireNativeViewManager`+`CodedError`+`SharedObject`;
   `version-evidence.ts`), and `expo` itself is implied only by that; masked-view
   and edge-to-edge need a non-string corroborating evidence kind (edge-to-edge is
   also accepted when `expoRuntime` is set, being an Expo SDK hard dependency).
   Rejected candidates are listed in `suppressedGuesses` with reason
   `no-expo-runtime` / `optional-probe`. RN 0.73 production bundles drop the
   ReactNativeVersion module; the RN version is then read from react-native's own
   `package.json` literal (`rnVersionFromPackageJsonLiteral`).

   | App | Hints | False positives (by name) |
   |---|---|---|
   | `rn-template-0.72` (release + `-g`) | 0 | 0 |
   | `react-navigation-example-0.85.3` | 1 (`react-native-pager-view`, via `RNCViewPager`) | 0 — this is one of the app's 9 real dependencies, previously either mis-tiered as "guessed" or silently suppressed depending on which precision-rule vintage produced a given number in this doc's older tables |

   What this tier does: a lone single-evidence-kind candidate that would
   otherwise have been silently suppressed now shows up in `hintedDeps` when
   its one kind is high-specificity, and `confirmedDeps`/`guessedDeps` are
   byte-identical with and without this tier's promotion logic.

4. **Confirm** (`src/deps/confirm.ts`, `--confirm` only): for the
   best-ranked guessed candidate per module, `npm pack <pkg>@<version>` (a
   plain tarball download — **never** `npm install`, so the candidate's own
   install-time scripts never run), extract by hand into a scratch RN
   project pinned to the target's detected RN version, bundle with Metro,
   compile with the matching `tools/hermesc/v<N>`, fingerprint, and match
   against the target. A candidate that clears the confirm minimum-evidence
   rule (below, "Confirm minimum evidence") has its signature written into
   the **project-local** DB (`<out>/.hbc2js/sigdb`, never the `--sigdb`
   directory), and into the **user cache** (`~/.cache/hbc2js/sigdb`) only
   under `--confirm-cache`. A candidate that fails to bundle/compile/match is recorded (not
   retried) in `<scratch>/confirm-failures.json`. Downloads are rate-limited
   (500ms between candidates by default). When a candidate's version has to
   be resolved by "nearest npm release by date" (no version evidenced),
   `nearestVersionByDateDetailed` prefers the nearest **stable** release over
   a nightly/prerelease and only falls back to the nearest prerelease — with
   the pick flagged (`usedPrereleaseVersion`) on the `ConfirmResult` — when a
   package has shipped no stable release at all.

   *Speed (CONFSPEED1).* Measured on an RN 0.76.5 scratch: `--reset-cache`
   made every Metro run re-transform all of React Native (10-19 s per
   candidate vs 2.3-5.5 s without; npm install 1.5-3.7 s, hermesc 0.4-4 s), so
   Metro now keeps its content-keyed transform cache (verdict-neutral). A built
   candidate's raw (pre-baseline-subtraction) fingerprint is also cached under
   `<user-cache>/confirm-fp/` keyed by package@version + hbc + hash scheme + RN
   version, so a re-confirm (new target, wiped project DB) does no npm, Metro
   or hermesc work. Not done: batching many candidates into one bundle (it
   would mix shared dependencies into every signature and change verdicts).

   *Worker pool (CONFPOOL1).* `--confirm-jobs N` (default `min(4, cpus/2)`;
   1 = serial) runs N workers, each with its own scratch RN project: worker 0
   is the usual scratch dir, workers 1..N-1 are `<scratch>-w<i>` siblings
   copied from the ready scaffold once and reused across runs (npm install
   into one dir is not concurrency-safe, so a dir is only ever used by one
   worker). With N>1 each worker also gets its own `TMPDIR` (Metro's cache
   location) inside its scratch dir. npm/Metro/hermesc run asynchronously;
   candidates are pulled from a shared queue, results land in candidate
   order (output identical to N=1), a failing candidate fails alone, and the
   500 ms registry rate limit is one shared throttle across workers.

5. **Report** (`src/deps/report.ts`): the human table / `--json` shape, plus
   `<out>/package.json` when confident. `DepsReport.moduleOwnership` is the
   module-id -> package mapping the M6 emitter needs (see "For M6" below).

## Evidence-directed matching
Before this task, step 2 above (`match`) always loaded and JSON-parsed
**every** signature file in every DB layer (`db.ts`'s `loadSignatures`) up
front, then scored the whole target function set against every one of
them — with the D17c bulk DB layered in (tens of thousands of signature files) this was by far the slowest operation in the product.

**Design.** `src/deps/candidates.ts` adds a candidate-derivation pass that
runs before any signature file is read: a single, cheap walk over the
bundle's own module string constants (already recovered structurally by
`inventory.ts` — no extra bytecode parsing) builds one evidence text blob,
then every candidate package name available in a DB layer — derived purely
from its filename (`<pkg>@<version>__hbc<N>.json`, no JSON parsing needed to
know a package's name — `packageNameFromSigFilename`) — is tested for
whether it occurs as a literal, case-insensitive substring anywhere in that
text: a `node_modules/<pkg>/...` path fragment, a quoted `require`-shaped
string, a deprecation-notice sentence naming the package
(`"...install it from 'react-native-foo' instead"`), a version banner, or
simply the name occurring inside a longer identifier (`ReactNative` contains
`react-native`). A second, scope-level pass catches a scoped package whose
own full name doesn't survive verbatim but a sibling under the same scope's
does (measured: `@react-navigation/native` doesn't appear verbatim in
`react-navigation-example`'s strings, but `@react-navigation/stack` does,
and the bare `@react-navigation/` prefix does too — evidently from a third
string the local DB has no signature for).

Matching thousands of candidate names against the evidence text one
`String.prototype.includes` call at a time would be O(patterns x text
length) — worse than useless at 32k patterns. `findCandidatesInText` is a
small Aho-Corasick automaton instead: O(total pattern length + text length +
match count), independent of how many candidate names exist. `db.ts`'s
`loadSignatures` gained an optional `{ candidates }` filter (omitted —
every caller before this task — is byte-for-byte the old exhaustive
behaviour); `listJsonFiles` skips any non-baseline file whose
filename-derived package name isn't in the candidate set. Baselines
(`_baselines/*`, foundational subtraction data, not named npm packages) and
the small `project`-local layer (explicit `--confirm` results) are always
loaded in full regardless of candidates.

**Default and `--exhaustive`.** `hbc2js deps` now runs evidence-directed by
default; `--exhaustive` (`runDeps({ exhaustive: true })`) restores the exact
previous behaviour — every existing test that constructs its own DB via
`loadSignatures(layers)` with no options is completely unaffected (that
call shape still means "load everything"; only `runDeps`'s own default
changed). One existing sweep test
(`tests/sweep/deps/corpus.test.ts`) needs the scope-prefix pass above to
still find all 9 of `react-navigation-example`'s known dependencies by
default — see below.

**Correctness bar (measured 2026-09-03).** `tests/gate/deps/candidates.test.ts`
runs both paths (default evidence-directed vs `--exhaustive`) against
`rn-template-0.72` and diffs `moduleAttributions`: **zero divergences** on
every module both paths attribute, and the `confirmedDeps` package sets are
identical (`react`, `react-native`). `tests/sweep/deps/corpus.test.ts`
(react-navigation-example-0.85.3, run directly, not via a diff) confirms all
9 known dependencies at "high" by default — same recall as `--exhaustive`
gave before this task; no recall drop was needed or shipped on either
committed correctness-bar fixture. `evidence-directed N vs exhaustive M`
attributions on `react-navigation-example-0.85.3`: identical, 9 confirmed
either way (`react`, `react-native`, `@react-navigation/stack`,
`@react-navigation/native`, `react-native-gesture-handler`,
`react-native-reanimated`, `react-native-screens`, `react-native-safe-area-context`,
`@react-native-async-storage/async-storage`).

**Wall-time (shared 41-file starter DB only — the D17c 32,708-signature
bulk DB was not used for this table):**

| Bundle | `--exhaustive` | default (evidence-directed) |
|---|---|---|
| `rn-template-0.72` | 0.39s | 0.35s |
| `react-navigation-example-0.85.3` | 0.82s | 0.87s |

At 41 signature files, load time is not the bottleneck for either path
(noise-level difference, sometimes negative) — this is expected and
doesn't demonstrate the fix; the premise of evidence-directed matching is that the cost is
in the DB's *file count*, not in matching a small starter set.


## Signature DB layering (D17b)

Lookup order, first hit per `package@version`+HBC-version wins:

1. **project-local** — `<out>/.hbc2js/sigdb/` (or `--sigdb <dir>`). Written
   by `--confirm`; committing this with a decompilation project makes its
   results reproducible offline for anyone who checks it out later.
2. **user cache** — `~/.cache/hbc2js/sigdb/` (respects `XDG_CACHE_HOME`).
3. **shared** — `tools/pkgsig/db/` in this repo (or the installed npm
   package — it ships alongside `dist/`, see `package.json`'s `files`).
   Disabled by `--no-shared-db`.

One JSON file format across all three layers (schema 2 —
`src/deps/sigdb-types.ts`), so a project-local signature can be copied
straight into the shared set (see "Contributing a signature upstream"
below).

### The D17c bulk DB (fetch, layering, and a real data-hygiene bug)

`tools/pkgsig/fetch-db.sh` fetches the D17c bulk signature DB (built on a build host, `docs/DECISIONS.md` D17c — ~2,000 packages across HBC 94/96/98/99,
32,708 signatures as of the first `2026-08-30` build) and unpacks it into a
local directory in the same schema-2 format as every other layer:

```sh
# From a public URL, once one exists:
HBC2JS_SIGDB_SOURCE=https://.../sigdb-20260830-partial.tar.zst \
  tools/pkgsig/fetch-db.sh [dest-dir]
# Straight from the build host (scp), before anything is published:
HBC2JS_SIGDB_SOURCE=$HBC2JS_REMOTE_HOST:<bulk-dir>/dist/sigdb-20260830-partial.tar.zst \
  tools/pkgsig/fetch-db.sh [dest-dir]
```

`dest-dir` defaults to the user-cache layer (`~/.cache/hbc2js/sigdb`), so a
plain `hbc2js deps <bundle>` picks it up automatically once fetched; pass an
explicit `dest-dir` and `--sigdb <dest-dir>` (or point it at
`<out>/.hbc2js/sigdb` before running `deps`) to layer it as project-local
instead, ahead of the shared starter set.

**Data hygiene, found measuring this task's baseline (2026-08-31, issue
#14).** The first archive (`sigdb-20260830-partial.tar.zst`, a partial/
interrupted build per its own filename) has 353 of its 32,708 files
(1.1%) with baseline subtraction (`docs/PACKAGE-SIGNATURES.md` §5.2)
silently skipped — `subtractedBaselines: []` on a non-baseline package,
meaning its function set is still an essentially-unsubtracted copy of
Metro's runtime plus, when the build scaffold pulled it in, all of
react/react-native. Verified directly: `@amplitude/react-native@2.17.0`'s
hbc94 file carries 4,244 functions, of which 4,150 exact-hash-match the
committed `rn-template-0.72` fixture — a fixture with **no** dependency on
`@amplitude/react-native` at all. Unfiltered, layering this archive turned a
clean 2-confirmed-dependency report into 134 "confirmed" dependencies, 133
of them false, entirely from a handful of contaminated files winning
exact-hash collisions against every large bundle's own react-native code —
exactly the failure mode `tools/pkgsig/bulk/baseline-subtract.mjs`'s own
header describes; these particular files just never went through it.

`fetch-db.sh` always runs `tools/pkgsig/filter-unsubtracted.mjs` on the
destination directory after extracting, which quarantines any such file into
`dest-dir/_rejected-unsubtracted/` (kept for audit, never read by
`loadSignatures` — it only reads `<dir>/*.json` and `<dir>/_baselines/*.json`)
before the DB is considered ready. Run it by hand against any existing sigdb
directory with `node tools/pkgsig/filter-unsubtracted.mjs <dir>`; it's
idempotent. This is deliberately *not* a change to `src/deps/db.ts`'s
`loadSignatures` itself — dozens of gate tests construct minimal
hand-written `SigDbFile` fixtures that don't bother populating
`subtractedBaselines` (irrelevant to what they test), and a cold
`--confirm` run with no baseline files reachable in any DB layer yet can
legitimately produce the same empty-array shape without being contaminated
data — so the check belongs at bulk-archive ingestion time, not as a
blanket load-time policy.

(CONSOLIDATION 28: this quarantine is a hard, unconditional check — `fetch-db.sh`
has no flag to skip it — covered directly by `tests/gate/tools/filter-unsubtracted.test.ts`.)

Even after quarantining those 353 files, layering all ~32,000 remaining
ones exposed a second, distinct problem — see "Cross-package hash
ambiguity" above (§6.7): whole families of npm packages sharing
near-identical generated boilerplate independently reaching "high"
confidence off the same shared evidence. Both fixes are necessary together;
neither alone was sufficient (measured: unsubtracted-file quarantine alone
still left 6 real false positives on `rn-template-0.72`; the ambiguity threshold alone, without quarantining first, would
still be scoring against contaminated function sets).

## Evidence-weight rationale and known limitations

- **Hash matching is HBC-version *and* library-version sensitive.**
  `docs/PACKAGE-SIGNATURES.md` §5.6 found that a signature DB built from a
  2026-era RN/react-navigation release attributes under 1% of the modules of some
  shipped apps, because their actual bytecode — though tagged
  the same HBC major version — comes from a considerably older library
  release. The guess stage's native-module clue is the practical fix: it
  survives version drift completely, since native-module names essentially
  never change across a package's history.
- **`react-foundation`/`react-native-foundation` baseline files are not
  npm packages.** They exist purely so every *other* package's signature
  file can have Metro's shared runtime/polyfill functions subtracted out of
  it (`docs/PACKAGE-SIGNATURES.md` §5.2) — attributing an app's own
  first-party code to "react-foundation" via a weak dependency-edge
  coincidence is exactly the failure mode the tightened threshold above
  guards against.
- **Confidence never crosses into code substitution here.** `hbc2js deps`
  only ever reports; deciding whether to emit `require("pkg")` in place of
  decompiled code is M6's call, gated on `DepsReport.moduleOwnership`
  (confirmed-tier only).
- **Object-prototype safety**: every string-keyed lookup table this stage
  uses (`native-modules.ts`, the URL-host map, the APK asset-hint map) is a
  real `Map`, not a plain object literal — a bundle's own string constants
  are untrusted input, and a plain-object lookup keyed by a string like
  `"hasOwnProperty"` or `"constructor"` would silently return an
  `Object.prototype` member instead of `undefined` (`tests/gate/deps/guess.test.ts`
  has the regression test).

## `DepsReport` JSON schema (issue #14's open Q)

`--json` prints `DepsReport` (`src/deps/report.ts`) verbatim. Field names a
prior consumer got wrong by guessing (`.name` instead of `.package`,
`.strings` instead of `.topStrings`) are exactly why this section exists —
read this before writing a `--json` consumer rather than re-deriving the
shape from the human table.

| Field | Type | Meaning |
|---|---|---|
| `input` | `string` | The path passed on the CLI. |
| `hbcVersion` | `number` | Parsed Hermes bytecode version (never guessed from the RN version — the reverse). |
| `totalFunctions`, `totalModules` | `number` | Whole-bundle counts from the module inventory. |
| `reactNativeVersion` | `string \| null` | RN version: the bundle's own `ReactNativeVersion` constants when present (`reactNativeVersionSource: "bundle-string"`, `src/deps/version-evidence.ts`), else (production bundles usually drop that module) `pickReactNativeVersion` uses the bundle's exact react version: in an Expo bundle the one Expo SDK pinning that react gives its react-native (`"expo-sdk-react"`, `src/export/expo-bundled-modules.json`); a signature match whose RN line cannot install beside that react is discarded for the RN line the react version implies (`"react-peer"`, `rnForExactReact` over `rn-compat.json`: newest line whose react peer floor has react's major.minor), measured rnver-1130 on corpus a11/a17 (RN 0.72.17/0.78.3 -> 0.81.5, expo 51 -> 54); else the highest-confidence matched `react-native`/`react-native-foundation` signature (`"signature-match"`: the DB only holds some versions, so this is a nearest match, not corroborated); `null` if neither. `reactVersion` is read the same way from the `react` module's version constant. A bundle-string version also replaces the version of the confirmed `react-native`/`react` entries (`versionEvidence: "bundle-string"`). |
| `reactNativeVersionConsistentWithHbc` | `boolean \| null` | F4 (issue #14): `null` when `reactNativeVersion` is `null` (nothing to reconcile) or the parsed `hbcVersion` has no documented RN range; otherwise whether `reactNativeVersion` falls inside the range `docs/TOOLCHAIN.md`'s table documents for this `hbcVersion` (e.g. HBC96 → RN 0.72.x-0.87.x, widened from 0.73.x-0.81.x 2026-09-18 -- see "RN version reconciliation (F4)" below). |
| `reactNativeVersionExpectedRange` | `string \| null` | Human-readable RN range for this `hbcVersion` (populated whenever one is known, not only on a mismatch), e.g. `"RN 0.72.x-0.87.x"`. |
| `confirmedDeps` | `ConfirmedDep[]` | `{ package, version, confidence, modulesCovered, moduleTotal, source }` — `package` (not `.name`), High-tier or `--confirm`-verified. Written into `package.json`. Optional `forkOf` / `forkEvidence` (corpus-fork-relabel): `package` is a fork the bundle names, `forkOf` the upstream whose signature matched, `version` that upstream's version. |
| `guessedDeps` | `GuessedDep[]` | `{ package, version, confidence, modules, evidence }` — evidence-scored leads clearing the precision rules (≥2 independent evidence kinds, confidence ≥0.5). Never written into `package.json`. |
| `hintedDeps` | `HintedDep[]` | `{ package, version, confidence, evidenceKind, evidence }` — single-evidence-kind leads kept only when that one kind is high-specificity. Reported for visibility only. |
| `suppressedGuesses` | `SuppressedGuess[]` | `{ package, confidence, evidence, reason }` — what the precision rules weighed and dropped, and why. |
| `unattributedModules` | `UnattributedModule[]` | `{ localModuleId, factoryFunctionIndex, instrCount, topStrings }` — `topStrings` (not `.strings`), the module's first 8 string constants; likely first-party app code. |
| `moduleOwnership` | `ModuleOwnership[]` | `{ localModuleId, factoryFunctionIndex, package, version }` — flat module→package map, **confirmed-tier owners only** (the M6 contract, see below). |
| `attribution.totalModules`/`matchedModules`/`guessedModules`/`unattributedModules`/`percentAttributed` | `number` | Module-**count** attribution (pre-existing). |
| `attribution.totalInstrWeight`/`matchedInstrWeight`/`guessedInstrWeight`/`hintedInstrWeight`/`unattributedInstrWeight` | `number` | F2 (issue #14): the same split, summed by `instrCount` instead of counted — see "By-instruction-weight metric" below. |
| `attribution.matchedInstrWeightByBasis` | `{ exact, fuzzyStrings, fuzzyOnly }` | `matchedInstrWeight` broken out by `ModuleAttribution.ownerBasis` — how much of "matched" rests on the version-tolerant `fuzzy-only` tier. |
| `attribution.percentAttributedByWeight` | `number` | By-weight mirror of `percentAttributed` (matched+guessed). |
| `attribution.percentVerifiedByWeight` | `number` | **The headline number.** Matched (signature-verified, any basis) only, by weight — excludes guessed/hinted deliberately, since only a real signature match ever justifies code substitution (D17a). |
| `nativeChannel` | `{ deps: NativeChannelDep[] } \| null` | spec 27 §L7: the second, native-side ("literal package name") identification channel, merged against `confirmedDeps`/`guessedDeps`/`hintedDeps` above and de-duplicated by npm package name. `null` when the input was not an `.apk`, or the `.apk` had no readable native side (native ingestion never fails a deps run — §1.4). Each `NativeChannelDep` is `{ package, channel: "both" \| "native-only", evidence, nativeModuleCount }` — `evidence` is `["native-package","js-fingerprint"]` when this same package was also found by the JS-fingerprint channel above, `["native-package"]` alone for `channel:"native-only"` (a lib the JS side missed entirely — the IDEAS doc's "deps recall is partial" tail). A first-party (app-namespace) native module, or one under no curated third-party prefix, is never resolved to an npm package here at all (`src/native/native-deps.ts`'s `nativePackageForImplClass`). |

Two related, but distinct, module-level shapes exist below `DepsReport`
(reachable via `matchInventory`/`buildReport` directly, not part of
`DepsReport` itself): `MatchReport.moduleAttributions` (`src/deps/match.ts`)
is the *raw* per-module match-stage result (`owners`, `ownerBasis`,
`instrCount`, ...) for every module, matched or not; `DepsReport`'s own
`moduleOwnership` is the much narrower, M6-facing filtered view (confirmed
packages only). Don't conflate `moduleAttributions.owners` (raw hash-match
package@version strings, can be empty, ambiguous, or baseline-aliased) with
`moduleOwnership` (already resolved to one package/version per module,
confirmed-tier only).

### By-instruction-weight metric (F2)

Module-**count** attribution (`percentAttributed`) can look healthy while
the bundle's actual bytecode is barely touched — a real app's modules vary
hugely in size, and a handful of huge unmatched app modules (or a handful of
tiny matched ones) skew a raw count arbitrarily. `attribution`'s `*InstrWeight` fields
(above) sum `ModuleAttribution.instrCount` — already computed by the match
stage — instead of counting modules 1:1, giving the same
matched/guessed/hinted/unattributed split weighted by how much bytecode each
category actually represents. `percentVerifiedByWeight` is the number to
headline: what fraction of the bundle's real bytecode is hash-verified
library code a future M6 pass could actually strip.

`tools/deps-truth.mjs`'s `scoreAgainstTruth` mirrors this at the
*known-library-module* granularity too (`perModuleByWeight`, alongside the
pre-existing module-count `perModule`) — recall over the instructions truth
says belong to a real dependency, not just their count — and
`formatScore`/the human CLI table (`formatReportText`) both print the
headline weight line.

### RN version reconciliation (F4)

`detectReactNativeVersion` (`src/deps/report.ts`) picks the best-confidence
matched `react-native`/`react-native-foundation` signature's version — but
exact-hash matching against a *near-but-wrong* version, sampled because the
signature DB doesn't have the app's real one, can outrank the truth on raw
`exactCoverage` alone. `HBC_TO_RN_RANGE`
(`src/deps/report.ts`, from `docs/TOOLCHAIN.md`'s own version table) gives
each HBC version's documented RN release range; `detectReactNativeVersion`
now prefers a range-consistent candidate over an inconsistent one when both
are tied at the same confidence tier, and `reconcileReactNativeVersion`
always reports whether the version actually picked is consistent —
surfaced as `reactNativeVersionConsistentWithHbc`/`reactNativeVersionExpectedRange`
in `DepsReport` and as an inline `WARNING` line in both the human table
(`formatReportText`) and `tools/deps-truth.mjs`'s score output when it
isn't. This never silently fixes a wrong match — an inconsistent version can
still be the best (or only) evidence available and is still reported, just
flagged.

**Range.** `HBC_TO_RN_RANGE`'s HBC96 entry is `RN 0.72.x-0.87.x`: RN apps routinely pin `hermes-engine`/`hermesc` independently of the `react-native` npm version (Gradle/Podfile overrides are routine), so a HBC96 bundle built against react-native@0.72.x is a normal toolchain combination, not a wrong match. `tests/gate/deps/rn-version-range.test.ts` covers every documented HBC-to-RN pairing.

## For the M6 emitter (D19)

`DepsReport.moduleOwnership` (also reachable via
`matchInventory`+`buildReport`, or the whole pipeline via `runDeps`, all
exported from `src/index.ts`) is a flat array of
`{ localModuleId, factoryFunctionIndex, package, version }` — one entry per
Metro module confidently owned by a package in `confirmedDeps`. M6 should
skip emitting a `src/module_<id>.js` file for any id present here, and
instead ensure that package/version pair is in the emitted `package.json`'s
`dependencies` (already handled automatically when going through the CLI's
`--out` flag; call `packageJsonDependencies(report)` directly when embedding
`runDeps` programmatically).

`hbc2js export`'s `--substitute safe` (docs/specs/29-export.md §5,
`src/export/substitute.ts`) goes one step further than "skip the file": when
a package's module-graph boundary is unambiguous (exactly one module in
`own(P)` receives an edge from outside `own(P)`), it deletes every module in
`own(P)` from the export tree and rewrites the one boundary edge to a real
`require("<package>")`, using this same `moduleOwnership` field plus
`index/modules.json`'s `DepEdge[]` graph (§7.1) — no new deps-side data, an
export-side boundary analysis over what `moduleOwnership` already reports.
`ConfirmedDep.confidence` is a `ConfidenceTier` string here (`"high"` always,
by this file's own "only High-tier ... are reported" rule above); §5.2's
literal "confidence >= 0.8" is checked against a tier -> score mapping
(`src/export/substitute.ts`'s `tierConfidenceScore`) rather than a field this
report exposes directly.

## Ground truth (D17d)

`tools/deps-truth.mjs <bundle.hbc> <bundle.map> --bundle-js <bundle.js>
[--write-truth deps-truth.json] [--also-hbc <debug.hbc>]` derives per-module
truth from Metro's source map (`--sourcemap-output`): each minified `__d(...)`
line ends in `},<id>,[deps]);`, the map gives that line's source path, and
`node_modules/<pkg>/package.json` gives the version. The compact
`deps-truth.json` (module id → package@version, direct deps from the app's
package.json, transitive edges, .hbc sha256s) is what a fixture commits;
`tools/deps-truth.mjs <bundle.hbc> deps-truth.json` scores a report:
precision/recall for the confirmed and guessed tiers, per-module accuracy,
false positives and misses by name. Gate: `tests/gate/deps/truth.test.ts`
(confirmed-tier false positives must be 0 on release *and* `-g`); sweep:
`tests/sweep/deps/truth-react-navigation.test.ts` (skips until that
fixture's map/truth exist locally — its fetch.sh clones the react-navigation
monorepo and runs `pnpm install` + `expo export`, which is not cheap; add
`--source-maps` to the export and run the truth tool on the result).

**Sha pin drift (2026-09-28, J1 housekeeping).** A local re-fetch had
regenerated `react-navigation-example.hbc` (release, `-O`) without
regenerating `deps-truth.json`, so `hbcSha256Matches` failed for that variant
with a bare, message-less `assert.ok`. The fix was to re-pin
`deps-truth.json`'s `hbcSha256s["react-navigation-example.hbc"]` to the
file's actual sha256 (a local, gitignored artifact like the rest of this
fixture), because the source JS it is compiled from is unchanged and so the
module/package truth data is unaffected: the re-measured numbers below match
the previous run to within rounding, and confirmed-tier precision is still
100%, which it would not be if the scored `.hbc` and the map-derived truth
had come apart.

`hermesc -O` is deterministic here. **The provenance of this fixture is
what is actually unreliable, and it is worse than a stale pin** — three
facts to know before touching it:
- `fetch.sh` clones `react-navigation/react-navigation` with `--depth 1`
  at whatever `main` happens to be (BUILD.md: "or later — repo moves"), so
  re-running it does **not** restore this fixture; it builds a *different*
  app version. The map, the truth file and both `.hbc`s must then be
  regenerated together in that same run. Never re-pin a sha alone after a
  `fetch.sh` run — that would score a new bundle against old truth.
- BUILD.md's "Sizes, timing, hashes" table is **stale for all three
  artifacts** (it records bundle `07b00f6d…`, release `a8a42a70…`, debug
  `145ae44c…`; on disk they are `cf281f2f…`, `f103dd81…`, `349bc937…`), so
  that table cannot be used to validate a regenerated fixture.
- The sha the truth file previously pinned for the release build
  (`c8f81016…`) is **unexplained**: it is not what this bundle compiles to
  with this compiler, and the hermesc binary (dated before both builds) did
  not change between them. Most likely it is a snapshot from an earlier
  fixture generation. The debug pin was never broken, and the truth's debug
  pin matches the on-disk debug build, which is why the truth data itself is
  still trusted.

`tools/deps-truth.mjs`
now exports `shaGuardMessage(score, truthPath)` for an actionable failure
message (names the file, the truth file, and points at `fetch.sh`/`BUILD.md`)
instead of an opaque assertion; `tests/gate/deps/truth-sha-guard.test.ts`
regression-tests it against the committed `rn-template-0.72` fixture. With
the pin fixed, `react-navigation-example.hbc` (release) measures again: 75
truth packages (60 direct), confirmed 10 reported (precision 100%, recall
13.3% of all / 16.7% of direct), guessed 0, per-module by instruction weight
34.2% correct / 3.8% via dependent / 27.3% wrong / 34.8% unattributed, 59.8%
of all bundle instructions attributed overall — matching the debug (`-g`)
build's numbers to within rounding, as expected since both come from the
same source bundle.

Fixture: `tests/fixtures/bundles/rn-template-0.72/truth/` (a rebuild of the
template with the map; `BUILD.md` has the recipe). Numbers, 2026-08-30:

| | before (1b679a3) | after |
|---|---|---|
| release: confirmed | react-native@0.72.17, react@18.2.0 (precision 100%, direct recall 100%) | same |
| release: guessed | 12 packages, **0 true** (stack, react-redux, native, async-storage, toolkit, axios, immer, lodash, moment, gesture-handler, reanimated, zustand) | 0 reported, 1 suppressed (`--json` lists it) |
| release: per-module | 424/435 attributed | 334/432 library modules correct (77.3%), 51 attributed to the package that depends on them, 40 wrong, 7 unattributed; 0 app modules attributed |
| `-g`: confirmed | **none**, rn=null, 3.7% attributed, npm-search junk | react-native@0.72.17, react@18.2.0, rn=0.72.17, 0 guessed |
| `-g`: per-module | 0 | 325 correct (75.2%), 48 via dependent, 40 wrong, 19 unattributed; 0 disagreements with the release build |

Recall over *all* 20 truth packages is 10% by construction: the DB
fingerprints `react-native` with its dependencies bundled (minus the three
baselines), so `@babel/runtime`, `invariant`, `prop-types`, `scheduler`, ...
are reported under `react-native` (the "via dependent" column). The 40
"wrong" modules are `@babel/runtime`/`prop-types` helpers attributed to
`react-native` while truth says another dependent, 4 `react` modules owned by
the `react-native` signature, and 1 RN module the `@react-navigation/stack`
signature still contains (baseline-subtraction gap). The `-g` residue (19
unattributed) is string-less factories under 16 instructions, where the
fuzzy+string fallback is deliberately not trusted.

## Real-world measurement

The fixture numbers in "Ground truth (D17d)" above are a controlled baseline:
a small app built from source with an exact dependency tree. They are
the right numbers for regression-testing `hbc2js deps`, and they are
optimistic about real-world performance: published apps carry patched
dependencies, workspace-internal forks and generated code, and a store
bundle comes from a toolchain this tool does not control. The real-world
numbers below lead; per-app counts are in `docs/METRICS.md`.

Three open-source apps were rebuilt from the upstream version matching
the store APK and scored against Metro source-map truth (`tools/deps-truth.mjs`),
offline against db-v3:

| app | truth packages (direct) | own build: confirmed / precision / recall | store bundle: confirmed / precision / recall | recall gap |
|---|---|---|---|---|
| bluesky-social/social-app | 198 (198) | 44 / 68.2% / 15.2% | 37 / 67.6% / 12.6% | -2.6 pt |
| rainbow-me/rainbow | 518 (211) | 136 / 64.7% / 17.0% | 121 / 64.5% / 15.1% | -1.9 pt |
| MetaMask/metamask-mobile | 749 (306) | 172 / 72.7% / 16.7% | 144 / 70.8% / 13.6% | -3.1 pt |

**Dated baseline (db-v3 era, 2026-09/10).** Later work moved these figures (precision rules, exact-version and population overlays, tiny-package coverage path: e.g. Expensify recall 30.9% offline, 58.0% to 64.2% with an overlay taken from the truth file). `docs/METRICS.md` is the source of truth for current precision/recall; the table and bullets below are the original real-world baseline.

- Real-world recall is 13.6% to 17.0% of true dependencies, far below
  the fixture's. The own-build to store gap is small (1.9 to 3.1 points); the large gap is
  fixture to real app, which is signature coverage: these apps have 198 to 749
  true dependencies and db-v3 has no usable signature for most of them.
- `--confirm` added 0 to 4 confirmed packages per measurement across six
  measurements (three apps, own build and store). Recall never moved and
  precision dropped slightly in five of six. The remaining 79 to 85% recall gap is a
  signature-coverage problem, not a confirm-stage problem.
- A separate `--confirm` sweep over real bundles saw `react-native bundle`
  candidate-build failures on 10 to 48% of candidates per app, and timed
  out on 3 apps at the 900 s cap. The precision proxy over the wider corpus was not run.
- 27-APK sweep: 22 apps have a Hermes bundle, 18 give a module inventory
  (mean 292 confirmed and 13 guessed dependencies per app, about 22 s each,
  offline); 5 have no Hermes bundle; 4 report `totalModules: 0`
  (docs/BUGS.md `corpus-B4`).

Harness defects found by this measurement are fixed with tests
`corpus-B1` (bundle entries over 64 MiB), `corpus-B3` (`deps-truth.mjs`
silently scored 0 truth packages for `__d((function...),id,[deps])`
wrappers) and `corpus-B5` (custom-named `assets/*.bundle`).

### Confirm minimum evidence (corpus-confirm-precision)

On real apps `--confirm` added false positives and no recall (one app went
from 72 to 209 unique confirmed packages; the additions were generic names
like `name`, `focus`, `atob`, `i`, each matching 1-3 modules). The cause:
a bare string in the bundle equal to a DB package name (`guess.ts` 3b,
`knownPackages`) proposes the package; confirm builds it and scores it
alone against the target, so `match.ts`'s ambiguity gate never fires; and
confirm accepted the "medium" tier, which is one module-factory hit. A hit
could also be a module of the candidate's own bundled dependency tree that
the match stage already attributed to that dependency. A confirm now needs
tier "high" and at least 3 module factories (`confirmMinimumEvidence`,
`src/deps/confirm.ts`) that exact-match the target, weigh at least 16
instructions, are not baseline- or dependency-flagged, and sit on target
modules no db-match package already owns. One or two such hits are enough
only when the guess evidence includes a native-module, url-host or
`name@version` string. A bare package-name string does not count, because
that is how the junk got proposed. Anything else stays guessed. Confirm also
wrote its signatures into the `--sigdb` directory it was scoring against
(the project layer is that directory when `--sigdb` is given) and into the
user cache, which every later run reads. So one app's run changed the next
app's report: db-v3 grew from 71,571 to 72,266 files during a corpus run.
It now writes only to `<out>/.hbc2js/sigdb`, and to the user cache only
under `--confirm-cache`. Regression tests:
`tests/gate/deps/corpus-confirm-precision.test.ts`.

### Next deps items (loss categories)

Misses (in truth, not in `confirmedDeps`) fall into three categories. The scorer
does not yet tag misses by cause, so the sizes below are by inspection.

1. **No signature in db-v3.** The large majority of misses (for example, the
   MetaMask run: 306 direct dependencies, 172 confirmed, most of the gap being
   workspace-internal packages and polyfills with no published tarball).
   Next: a monorepo-aware signature source that fingerprints packages
   from a workspace checkout (`packages/<name>`), as `deps-truth.mjs --root`
   already resolves them for truth.
2. **Proposed but not confirmed.** Real evidence below the confirmed bar
   (14 to 29 guessed and 9 to 17 hinted per ground-truth app). Next: re-examine the
   Medium/Low tier thresholds (`docs/PACKAGE-SIGNATURES.md` 5.4) against this
   real population; they were tuned on the fixture.
3. **Lost at the confirm bar.** Smallest: `--confirm` never moved recall.
   Least urgent.

Order: first make `deps-truth.mjs` tag each miss with its category;
then the workspace signature source; then the threshold re-tuning.

## Shared DB size

`tools/pkgsig/db` is ~16 MB as of this task (40 signature files + baselines,
`docs/PACKAGE-SIGNATURES.md` §5.3/§5.5) — comfortably under the ~40 MB
budget. If a single package's signature file grows unusually large (e.g. a
package that transitively re-includes a lot of code none of the three
foundation baselines cover, `docs/PACKAGE-SIGNATURES.md` §5.3's own
`@react-navigation/stack`@HBC98 example at 1.4 MB), note why in the commit
rather than silently letting the budget creep.

## Classification (D17h/D17j/D17i stage 2): library vs custom code, WITHOUT naming
Naming a dependency (package@version, everything above) is the hard, slow
problem — real recall depends on the signature DB having this exact
toolchain's builds. D17h ships a separate, easier capability: classify each
Metro module as third-party LIBRARY (ignorable) vs the app's OWN "custom"
code *without* naming the package at all. This is `src/deps/classify.ts`
(`classifyInventory`/`classifyModule`), wired additively into `runDeps`
(`DepsRunResult.classification`, `DepsReport.classification`, printed as a
headline line in `formatReportText`) — it does not touch match/guess/confirm
and can run even when the signature DB is empty.

**D17j (2026-08-31) reframed which signals are PRIMARY.** D17h's original
design leaned on cross-app recurrence against a multi-bundle "commonality
index" — real, but useless on a brand-new app the tool has never built an
index for, and (below) still weak even with one. D17j adds two signals
that work from evidence **inside a single bundle**, no corpus required, and
promotes them to primary; cross-app recurrence is kept as a bonus on top.

**Signals, in priority order:**

0. **Cross-app recurrence (bonus, D17h).** Per-*function* exact bytecode
   hash (the same hash `match.ts`'s signature DB uses, masking the Metro
   dependency-map index per `sig-normalise.ts`) looked up in a "commonality
   index" of hash -> count of DISTINCT contributing bundles, gated by a
   FLIRT-style `minInstr` floor (default 8). A module is library when a
   majority (default ≥50%) of its own instruction weight comes from
   functions whose hash recurs in ≥2 distinct bundles. Silent (never fires)
   on an empty/absent index — the normal state for a brand-new app.
1. **`node_modules`/bare package-path evidence (primary, D17j, strong).**
   A `node_modules/<pkg>/...` substring, or a bare (prefix-stripped)
   `<pkg>/lib|dist|src|.../*.js` package-relative path, in the module's own
   string constants (`libraryPathEvidence`, extracts the package name).
   `pkg@x.y.z`/`pkg vN.N.N`-shaped version-banner strings score the same
   tier (`package-name-version-string`). **Measured silent on both
   committed release fixtures** (`rn-template-0.72`,
   `react-navigation-example-0.85.3`) — Metro strips `node_modules/`-shaped
   require paths from optimised/release output, so this signal in practice
   fires mainly on `-g`/debug builds, source-mapped bundles, and libraries
   that self-embed a version banner.
2. **App-vocabulary presence (primary, D17j, the key idea).** The app's
   OWN vocabulary — derived straight from the bundle itself
   (`deriveAppVocabulary`), no cross-app corpus needed:
   - Any string independently recognisable as app-specific **by shape**,
     regardless of how often it recurs: a reverse-DNS/scoped bundle id
     (`com.example.myapp`), a `Screen`/`Route`/`Navigator`-suffixed
     identifier, an asset path, or a URL (the hostname itself is added to
     the vocabulary, not just the one concrete URL string, so a different
     path on the same host still matches).
   - Any other string that recurs across several distinct modules
     (≥3 by default) without being near-ubiquitous (≤15% of all modules) —
     the shape a shared route name, UI-copy constant, or API path prefix
     takes — **after** excluding generic JS/library boilerplate: known
     error-message shapes, and (the dominant real-world source of noise,
     found by measuring on `rn-template-0.72`) bare identifier-shaped
     tokens (`render`, `forwardRef`, `componentWillUnmount`, `__detach`,
     ...) and well-known JS/React/RN globals (`Array`, `Reflect`,
     `HermesInternal`, `Component`, ...) — these recur in nearly every
     module of nearly every bundle because they're common surface, not
     because they say anything about one particular app.
   A module whose strings hit the vocabulary is CUSTOM.
3. **Structural shape (D17j, weakest, last-checked).** ≥2 functions,
   ≤75 avg instructions/function — only consulted once app-vocabulary has
   already been ruled out for the module, so every one of its strings is
   already known not to be app-specific/vocabulary. (An earlier version
   also capped the module's raw string *count* at ≤2 on the theory that
   library modules have few strings; measured false on large bundles —
   median 16 string constants per module even in pure react-native runtime
   code — and dropped: string *content*, already vetted above, is the
   signal, not string count.)

**Combination rule:** a module is **LIBRARY** if node_modules-evidence OR
(no app-vocab AND generic structural shape); **CUSTOM** if app-vocab is
present; else **UNKNOWN** — doubt is reported honestly rather than defaulted
either way, now that app-vocabulary gives a real positive way to decide
CUSTOM. (D17h's original design defaulted "no signal" to `app`; D17j
replaces that default with `unknown` since a real positive CUSTOM signal
now exists.) Each classification also carries a `confidence` (0..1, string
evidence ~0.85-0.95, app-vocabulary scaled by how many distinct tokens
matched, structural-shape ~0.35) and a `libraryPackageHint` (the package
name extracted from node_modules/version-banner evidence, when present —
a hint only, not run through `guess.ts`/`match.ts` naming/confirmation).

**Commonality index** (optional; default path `tools/pkgsig/commonality-index.json`): hash + distinct-bundle-count
only, never bundle content or a bundle identifier — it would be safe to commit (D16), but it is **not tracked and nothing in the repo builds it**: `tools/pkgsig/build-commonality-index.mjs` does not exist (the build/merge logic is `buildCommonalityIndex`/`mergeCommonalityIndexes` in `src/deps/`). An absent index is fine (`classify.ts`; D17j's primary signals don't need one) and `EMPTY_COMMONALITY_INDEX` is used. The text below describes how a index would be built.
Built from one bundle per distinct app: the two committed open-source C3
fixtures (`rn-template-0.72`, `react-navigation-example-0.85.3`, debug/
`noopt`/`truth` build-variant copies of the same app deliberately excluded
so they don't inflate "cross-app" recurrence).

**Measured (2026-08-31): library-vs-custom % by weight, WITHOUT any
cross-app corpus** (`classifyInventory(inventory, EMPTY_COMMONALITY_INDEX)`
— i.e. D17j's primary signals alone, exactly what a brand-new app with no
commonality index gets on first run), vs. the OLD D17h recurrence-primary
number (cross-app corpus) and naming's own `percentVerifiedByWeight`:

| Bundle | HBC | naming verified-by-weight | OLD classify (cross-app corpus) | **NEW classify, corpus-free** |
|---|---|---|---|---|
| `rn-template-0.72` | 94 | 98.6% | 1.2% | **41.1%** |
| `react-navigation-example-0.85.3` | 98 | 59.8% | 1.7% | **26.5%** |

Both bundles moved up substantially, corpus-free (the old figures needed a
cross-app index; the new ones need none). `rn-template`'s jump (1.2% → 41.1%) is almost entirely
`structural-shape` (38,008 of its ~92k total instructions) — app-vocabulary
correctly stayed silent on library modules once the bare-identifier/known-
global exclusions above were added (before that fix, an earlier iteration
of app-vocabulary measured 90%+ **custom** on this bundle, i.e. it was
calling most of react-native's own runtime "custom" — fixed by
tightening `isGenericBoilerplate` rather than by loosening the signal's
reach).

**Honest false-positive-risk read.** `rn-template` is ~98.6%-library by
naming ground truth, so its measured 41.1%-library / ~53%-custom split
means roughly half the bundle is still library code labelled CUSTOM by this
signal set — the residual, known cause is `SCREEN_OR_ROUTE_RE`
(`Screen`/`Route`/`Navigator`-suffixed identifiers): real for an app's own
screen components, but react-navigation's *own internal* type/prop names
use the identical shape (`StackNavigator`, `NavigationRoute`, ...), so a
navigation-heavy bundle's own library code gets mistaken for app vocabulary
by the very heuristic meant to find it. This is the direction D17h always
considered safe to be wrong in (library code showing up as "custom" only
means an analyst reviews a bit more code, never that real app code goes
missing) — the reverse (real app code called LIBRARY) risks silently
hiding something real, and neither node_modules-path nor structural-shape
can ever fire on a module app-vocabulary already claimed, by construction
of the combination rule — but it does mean the corpus-free "% library"
number above should be read as a **floor**, not a ceiling: real
library-vs-custom precision needs either the bonus cross-app-recurrence
signal (which subsumes this case correctly since react-navigation's own
code, being byte-identical across the apps that ship it, recurs) or a
tighter app-vocabulary/screen-name heuristic — noted here rather than
chased further under this task's time box.

**Stage 3** (naming the classified-library modules, D17i point 3) can now
scope its work to exactly the modules this stage marks `library` — the
`guess`/`confirm` machinery already exists (`src/deps/guess.ts`/
`confirm.ts`); what it needs next is to be pointed at
`classification.modules.filter(m => m.classification === "library")`
instead of match's `unattributedModules`.

## Contributing a signature upstream

A project-local DB uses the exact same file format as the shared one. To
promote a `--confirm`-produced signature: copy
`<out>/.hbc2js/sigdb/<pkg>@<version>__hbc<N>.json` into `tools/pkgsig/db/`
(or run `hbc2js deps --confirm --sigdb tools/pkgsig/db <bundle>` directly
against it) — but **only for public npm package code**. Never copy anything
whose provenance traces back to an application.s own (non-npm) code.

## Adding a vendor module to the native-module hint registry

`NATIVE_MODULE_TO_PACKAGE` (`src/deps/native-modules.ts`) is the curated
`NativeModules.X`/`TurboModuleRegistry.get('X')` name -> npm package map the
guess stage's strongest single clue (0.75 evidence weight, §"Guess" above)
depends on. It is hand-curated, not derived from any signature DB, and not
exhaustive by design -- extend it whenever a real native module is found
missing. To add one:

1. Find the module's real bridge-registered name. This is the string its
   native side's `getName()` (Android) or `RCT_EXPORT_MODULE()`/explicit
   name argument (iOS) returns -- **not** the class name, and not always the
   package's own npm name. Get it from the package's own public source (its
   Android `getName()` method or iOS `RCT_EXPORT_MODULE`), or, for a
   specific app under investigation, from that app's own decoded APK
   (`apktool d`, then the `getName()` method body of the matching
   `*Module.smali`/`*ViewManager.smali` file) -- **never commit the decoded
   APK or any bundle-specific string extracted from it**; only the resulting
   generic `name -> package` mapping (independently true for every app using
   that package, not specific to the one that prompted the search) belongs
   in this file, exactly like every existing entry.
2. Add one `Name: "npm-package-name"` line to `NATIVE_MODULE_TO_PACKAGE`, in
   the thematic cluster it fits (or a new one), with a one-line comment
   citing how it was verified if it's not obvious from the name.
3. A package can register more than one bridge name (a `NativeModule` and
   one or more `ViewManager`s, or a different name per platform) -- map
   every name variant you find to the same package; duplicate keys pointing
   at the same value are fine and expected (see `RNDateTimePicker`/
   `RNDatePicker`, or `RNBiometrics`/`ReactNativeBiometrics` below).
4. Add or extend a `tests/gate/deps/*.test.ts` case asserting the new
   entries (`tests/gate/deps/native-modules-registry.test.ts` is a template).
   A registry change with no test is a silent, unverifiable claim.
5. Never delete an existing entry on a hunch that it's wrong -- if real
   evidence contradicts it (as `RNBiometrics` was, below), add the corrected
   entry alongside it and record which one the evidence actually supports,
   rather than guessing and removing.

### Inventory hash audit
`src/deps/inventory.ts`'s `InventoryModule.exactHash`/`fuzzyHash`/
`factoryStringSetHash` cover only the module's own FACTORY function, never
its nested closures (a Metro factory is very often just
`module.exports = function X(...) {...}` — the interesting logic lives in
the nested closure `X`, not the factory's own bytecode). Fixed:

- `InventoryModule` gained `factoryOnly: true` (a first-class marker on the
  three factory-only fields, not just a doc comment) and `fuzzyHashSet` (a
  new whole-function-set fuzzy hash, the fuzzy-tier analogue of the
  already-whole-set `stringSetHash`/`SigModule.functionSetHash`). Neither
  field changes what any EXISTING field computes — both are additive, so no
  shipped sigdb input changed.
- `seams.ts`'s local `fuzzySetOf` helper (recomputed the same thing by hand
  every call) was deleted; `tierOf` now compares `fuzzyHashSet` directly,
  the same single-hash-equality shape `stringSetHash`'s "exact" tier
  already used. Behaviour unchanged — `tests/gate/tooling/seams.test.ts`
  stays green.

**Consumer audit — every matching path in `src/deps/**`/`tools/pkgsig/**`
that reads `InventoryModule.exactHash`/`.fuzzyHash`/`.factoryStringSetHash`
or `SigModule.factoryExactHash`/`.factoryFuzzyHash`:**

| Path | Trusts a factory-only hash ALONE? | Wrong identification observed on rn-template? |
| --- | --- | --- |
| `src/deps/match.ts` `scorePackage` (`moduleExactHits`, package-level tier) | Factory-only, but gated by `isUnambiguous`/`hashOwnerNames` (>=20 distinct owners excluded) AND combined with function-level exact/fuzzy coverage across the WHOLE package before a tier is assigned — never alone. | No. `confirmedDeps` on rn-template is exactly `{react, react-native}`, matching the fixture's known ground truth (docs/DEPS.md `## Ground truth (D17d)`). |
| `src/deps/confirm.ts` `subtractBaseline` (`factoryIsBaseline` flag) | Factory-only, but this is a "is this factory a KNOWN TOOLCHAIN BOILERPLATE wrapper" flag, not a third-party package identification — a different, lower-risk semantic (the module is kept either way, never dropped or attributed to a package by this). | N/A — not a package-identification path. |
| `src/deps/confirm.ts` `computeBaselineHashes`, `tools/pkgsig/bulk/baseline-subtract.mjs` | No — whole per-function set (`SigFunction.exactHash`), not module/factory-scoped. | N/A |
| `src/deps/classify.ts` (`functionHashesForCommonality`, `classifyModule`'s `ModuleFunctionSample`) | No — whole per-function set via `ModuleInventory.functions`/`functionIndices`, library-vs-custom classification never reads `InventoryModule.exactHash`/`.fuzzyHash`/`.factoryStringSetHash` directly. | N/A |
| `src/deps/guess.ts`, `src/deps/db.ts`, `src/deps/dscan.ts` | No — no reference to these three fields at all. | N/A |
| `tools/pkgsig/d17f-build-exact-db.mjs` | Delegates to `confirm.ts` (above); no direct use. | N/A |

Held-out fixture (`tests/fixtures/bundles/react-navigation-example-0.85.3`)
was not run for the ORIGINAL 2026-09-18 audit that opened this row (it
requires `fetch.sh`'s network clone + `pnpm install` + `expo export`, out of
scope for that audit) — it IS now measured, by G4b, as part of
resolving this row (see the table row above): the fixture's own committed
`.hbc` is what exposed e7c83bfa's real bug in the first place.

**Follow-up: RESOLVED, see the table row above (G4c, 2026-09-28, correcting
G4b's own threshold the same day).**

### Guess stage on the held-out app

The D17a guess/confirm design
proposed 0 candidates on `react-navigation-example.hbc` (release), against
65 truth packages left unconfirmed. Diagnosed with `deps-truth.json` as
oracle before changing anything (a throwaway analysis script, not
committed): of the 65, **25 have every one of their truth modules already
attributed to a DIFFERENT package by the match stage** (the G4-series
factory-hash-collision problem documented above, e.g.
`react-native-gesture-handler`'s modules being claimed by
`@react-navigation/stack`) — `guess.ts` never sees these at all, since it
only scans `matchReport.unattributedModules`; this is the match stage's own
open problem, not the guess stage's, and out of scope here. The remaining
**40 have at least one genuinely unattributed module.** Of those 40, before
this fix, `guess.ts`'s four clue sources (native-module name, URL/API host,
package-name string, dependency edge) produced a package-level candidate
for only 2: `react-native-pager-view` (native-module `RNCViewPager`,
already curated) and `react-native-worklets` (a real db-match at `medium`
tier, but a single evidence kind, so suppressed — see below). Root causes
for the other 38, checked directly against their own bundle content:

1. **Bug, fixed this landing:** the curated `NATIVE_MODULE_TO_PACKAGE` map
   (`src/deps/native-modules.ts`) had zero entries for the Expo SDK, despite
   Expo being one of the most common RN toolchains and this fixture being an
   Expo app. Nine names — `ExpoFetchModule`, `ExpoAsset`, `ExpoBlurView`/
   `ExpoBlurTargetView`, `ExponentConstants`, `ExpoFontLoader`/
   `ExpoFontUtils`, `ExpoLinking`, `ExpoSplashScreen` — were observed live in
   the fixture's own release `.hbc`, each co-located in the same small
   factory function as a `requireNativeModule`/`requireOptionalNativeModule`/
   `requireNativeViewManager` call (not just a string that happens to match),
   and are independently verifiable against each package's own public
   source. Added (`tests/gate/deps/native-modules-registry.test.ts`, new
   test). Measured effect: `hinted` 1 -> 6 packages (all still 100%
   precision), and because `expo`'s and `expo-font`'s own factory functions
   ALSO separately carry a bare `"expo"`/`"expo-font"` string literal
   (`package-name-string`, a second independent evidence kind, since a
   package's own name now being in `NATIVE_MODULE_TO_PACKAGE.values()`
   automatically makes it `package-name-string`-eligible too, `guess.ts`'s
   `CURATED_PACKAGE_NAMES`), those two packages cleared the report's
   "≥2 independent kinds" precision bar and reached the actual `guessed`
   tier: **`guessed` 0 -> 2 reported, precision 100.0% (unchanged),
   recall-of-remaining 0.0% -> 3.1%** (measured via
   `HBC2JS_TIER=sweep node --test tests/sweep/deps/truth-react-navigation.test.ts`,
   both the release and debug `.hbc` variants). `confirmed`-tier precision
   and recall are untouched (still 10 reported, 100%, 13.3%/16.7%).
2. **Design limit, not fixed:** `matchReport.packages` (the loaded
   signature DB) has only 16 entries on this fixture — no signature file
   exists at all for `expo-modules-core`, any `@tanstack/*`,
   `react-native-tab-view`, most of `@react-navigation/*`'s own
   sub-packages, `react-native-drawer-layout`, `semver`,
   `@ungap/structured-clone`, `@expo/react-native-action-sheet`, any
   `@react-native-vector-icons/*`, any `@expo-google-fonts/*`, or a dozen
   smaller transitive packages (`invariant`, `nullthrows`, `hoist-non-react-statics`,
   `@babel/runtime`, `react-is`, `nanoid`, `use-latest-callback`, `warn-once`,
   `query-string`, `decode-uri-component`, `filter-obj`, `split-on-first`,
   `fast-deep-equal`, `escape-string-regexp`, `use-sync-external-store`,
   `react-freeze`, `standard-navigation`, `whatwg-url-minimum`,
   `abort-controller`). `db-match` evidence is structurally unavailable for
   an unfingerprinted package; growing signature DB coverage is separate,
   ongoing fingerprinting work (`tools/pkgsig/**`), not a guess-stage bug.
   These packages are also pure-JS with no native module, no known curated
   URL host, and — checked directly — no bare literal matching their own
   package name anywhere in their own unattributed modules, so no clue
   source in `guess.ts`'s current vocabulary can name them without either a
   DB fingerprint or a new heuristic broad enough to collide constantly
   (e.g. treating any bare kebab-case-shaped string as a package-name guess
   on its own — already deliberately rejected: `PACKAGE_NAME_LIKE` seeds an
   npm-search query only, never a standalone candidate, precisely because it
   is not specific enough). A generic shared helper (a Babel helper,
   `regenerator-runtime`, a polyfill) is this same limit's sibling case: it
   is evidence of nothing package-specific by construction, not a missed
   heuristic.
3. **Design limit, not fixed:** the `dependency-edge` clue actively
   misfires on this fixture's `@react-navigation/*` family — e.g. module
   1130 (`@react-navigation/routers`) guesses `@react-navigation/native`
   because all 3 of its identified dependencies happen to already be
   claimed by `native` (a real G4-series factory-hash collision, not a
   coincidence). These wrong guesses never reach the report because
   `report.ts`'s `addGuess` silently drops any candidate whose package name
   is already in `confirmedDeps` — which every one of these mis-pointed
   edges happens to be here — so today's 100% guessed-tier precision is
   partly a lucky byproduct of that filter, not proof the clue is sound for
   a tightly-coupled monorepo family. Recorded here rather than patched:
   the correct fix is on the match-stage collision this rides on (the G4
   table row above), not a guess-stage heuristic.

Regression test: `tests/gate/deps/native-modules-registry.test.ts`'s new
"2026-09-28 J2 audit" case (fails before the `native-modules.ts` change,
passes after — the nine names resolved to `undefined` beforehand). No
change to `src/deps/guess.ts` or `src/deps/report.ts` was needed or made —
the whole fix is the curated map, per D17a's own design (a specific,
verifiable name is evidence; a generic one is not).

### Where dependency recall is actually lost
Three items in a row concluded that dependency recall was capped by
signature-DB coverage. J2 saw only 16 signature entries load. J7 measured a
0.0 blind-vs-informed gap and named coverage as the lever. J4 then BUILT the
coverage - 2,159 packages, 71,300 dependency-subtracted signature files - and
recall did not move at all.

`tools/deps/candidate-coverage-probe.mjs` separates the two questions those
items conflated, per truth package: is a signature present in the loaded DB at
all, and did the package ever become a match CANDIDATE. On rn-template's
RELEASE build `index.android.hbc` against its committed truth file:

| | count |
|---|---|
| DB universe (J4's v2 build) | 2,161 packages |
| candidates actually derived | 88 |
| truth packages | 20 |
| **present in the DB universe** | **18 of 20** |
| of those, became candidates | 7 |
| **in the DB but never proposed as a candidate** | **11** |
| genuinely absent from the DB | **2** (`@babel/runtime`, `@react-native/assets-registry`) |

The 11 never proposed: `nullthrows`, `stacktrace-parser`,
`regenerator-runtime`, `event-target-shim`, `base64-js`, `whatwg-fetch`,
`abort-controller`, `@react-native/normalize-colors`, `memoize-one`,
`@react-native/virtualized-lists`, `use-sync-external-store`.

**So candidate derivation loses 11 packages where missing coverage loses 2.**
That is the number the J-lane was missing, and it is why building more
coverage changed nothing: `src/deps/candidates.ts` only proposes a package
whose NAME appears literally in the bundle text, and a minified release bundle
does not contain the string "base64-js" anywhere.

**The fix direction, designed but NOT implemented.** J4's v2 signature files
record each package's own npm dependencies in `subtractedDependencies`. So
once a package IS literally evidenced (react-native always is), its recorded
dependencies can be added as candidates with no string evidence of their own
names at all - which is exactly the set of 11 above. A test encoding this was
drafted against `deriveCandidatePackages` but the implementation was never
written, so **nothing here is landed and the 11 are still unproposed**.

**The constraint that makes this non-trivial, and the reason it is not a
one-liner:** confirmed-tier precision is 100% today and expanding the candidate
set is exactly how that gets lost. Adding a package's declared dependencies as
candidates is defensible because the dependency edge is recorded fact rather
than a guess, but every added candidate is another chance for a
factory-hash collision to be scored - and a contaminated signature once turned
a clean 2-dependency report into 134 confirmed with 133 false
(`tools/pkgsig/filter-unsubtracted.mjs`). Any landing here must report
precision alongside recall on both truth fixtures.

**LANDED (2026-09-29, closes the item above).** `deriveCandidatePackages`
now does exactly the one-level expansion described above: after the literal
string-evidence pass (before scope-prefix corroboration runs, so this never
stacks two inference steps), every DIRECTLY-evidenced package's own
`subtractedDependencies` are read (only the small number of on-disk
signature files whose OWN filename already names that package - never a
directory-wide scan) and their package names are added as candidates too.
`tools/deps/candidate-coverage-probe.mjs` had a broken relative import
(`./src/deps/...` from `tools/deps/`, resolving to a nonexistent
`tools/deps/src/`) - fixed in the same commit; it now reproduces the
baseline above exactly, confirming the fix, not just the diagnostic, is
correct.

Measured on both truth fixtures, release builds only (`index.android.hbc`,
`react-navigation-example.hbc` - never the `.debug.hbc` variant):

| | rn-template-0.72 `index.android.hbc` | react-navigation-example-0.85.3 `react-navigation-example.hbc` |
|---|---|---|
| candidates derived, before -> after | 88 -> 131 | 124 -> 213 |
| truth packages in DB that became a candidate, before -> after | 7/18 -> 18/18 (all 11 recovered) | 20/46 -> 35/46 (15 of 26 recovered; 11 remain unproposed, listed below - none are recorded dependencies of a directly-evidenced package on this bundle) |
| confirmed count, before -> after | 2 -> 2 (unchanged) | 10 -> 12 (`whatwg-url-minimum`, `hoist-non-react-statics` newly confirmed) |
| confirmed-tier precision, before -> after | 100% -> 100% (`falsePositives: []` both) | 100% -> 100% (`falsePositives: []` both) |
| recall-of-all / recall-of-direct, before -> after | 10.0%/100.0% -> 10.0%/100.0% (unchanged) | 13.3%/16.7% -> 16.0%/20.0% |
| probe: in DB but never proposed, before -> after | 11 -> 0 | 26 -> 11 (`react-is`, `query-string`, `decode-uri-component`, `fast-deep-equal`, `escape-string-regexp`, `expo-status-bar`, `expo-blur`, `react-native-pager-view`, `@tanstack/react-query`, `@tanstack/query-core`, `standard-navigation`) |

Acceptance was "recall rises on at least one fixture with precision still
100% on both" - satisfied on react-navigation-example, unchanged (not
regressed) on rn-template. rn-template's own confirmed/recall did not move
even though all 18 of its in-DB truth packages are now candidates: getting
loaded and scored is necessary but not sufficient for the match stage's own
confirm threshold (S1-S4), which this task did not touch. **Also verified
directly, unaffected:** the six rn-template `own(P)` boundary modules
(`react` 6-boundary, `react-native` 17-boundary, both already failing S2 for
an unrelated multi-entry reason) produce byte-identical `hbc2js export
--substitute safe --json` `unresolved`/`counts` output before and after this
change; the held-out fixture's `substitutedPackages` count is also unchanged
(0 -> 0 on this worktree's current baseline, which does not match the 1
this doc's G4d entry measured earlier - a pre-existing drift already
flagged there, not caused by this landing) with one additional
`ambiguous-owner` informational row (3 -> 4, purely transparency, since
loading more signatures gives the ambiguity check more claimants to
report - it never gates `substitutedPackages`).

Regression test: `tests/gate/deps/candidates.test.ts` "CAND: deriveCandidatePackages
adds a literally-evidenced package's own recorded npm dependencies
(subtractedDependencies) as candidates, even with zero string evidence of
the dependency's own name" - a synthetic 3-file signature DB (host, leaf
dependency, unrelated package) proving the leaf becomes a candidate and the
unrelated package does not.

**The 3.1% is NOT independent evidence, and the holdout is partly spent.** The nine Expo names were found by inspecting
the held-out app's own bundle and were then measured on that same app, so
this landing tuned the curated registry on the holdout and reported the
improvement against it. That is the same circularity J4's acceptance criteria rule out (the fingerprint population must be chosen
independently of the truth files; "the held-out react-navigation app is the
genuine holdout: its truth file is never used to choose the population").
Precision is not at risk here — the nine mappings are real Expo SDK facts,
verifiable from each package's own source, and would be correct on any app —
but `guessed` 0 -> 2 and `hinted` 1 -> 6 measure *coverage that was copied
off the measuring stick*, not a heuristic that generalises. Two consequences
to respect downstream:
- Do not quote 3.1% recall-of-remaining as a generalisation result, and do
  not use it as the J2 baseline that J4/J7 improve on. The honest baseline
  for native-module-hint coverage is "unknown until measured on an app whose
  contents did not choose the registry".
- To make it independent, populate `NATIVE_MODULE_TO_PACKAGE`'s Expo entries
  from Expo's own published module names (the SDK's packages each declare
  their native module name in their own source) with no fixture consulted,
  then re-measure this fixture. That is follow-up work, not done here.
This does not argue for reverting the entries: a curated registry SHOULD
know the Expo SDK, and finding the gap via the fixture is a legitimate way
to notice it. It argues only that the resulting number is not a measurement.

#### Why exact-version signatures miss
The v2 DB holds the exact truth version at hbc94 for the refused packages of
rn-template's RELEASE `truth/index.android.hbc` (RN 0.72.17), yet they score
0 exact / ~0 fuzzy hits. Probe: `tools/deps/sig-mismatch-probe.mjs` (usage
in its header; `--bundle index.android.bundle --hermesc tools/hermesc/v94/hermesc`
recompiles each package's own modules, cut verbatim from the app's Metro
bundle, as a small standalone bundle - a stand-in for the bulk scaffold).
Two compounding causes, both in how signatures are BUILT, not in matching:

1. **Operand-width opcodes are bundle-context dependent (cause c).** Hermes
   picks `GetByIdShort`/`PutNewOwnByIdShort` (8-bit string id) vs
   `GetById`/`PutNewOwnById` (16-bit) - and `*Long`/`*LongIndex` above that -
   from the string/function TABLE INDEX, i.e. from how big the whole bundle
   is. The mnemonic is in both the exact and the fuzzy hash, so the same
   source compiled in the ~80-module scaffold and in a 435-module app hashes
   differently on both tiers. Evidence on `truth/index.android.hbc`: the small
   recompile reproduces the signature residual (regenerator-runtime 21/22,
   whatwg-fetch 36/37, event-target-shim 24/25, deprecated-rn-prop-types
   11/14; the unreproduced one is the scaffold's `global`), so source and
   flags agree ((a),(b),(e) ruled out for these); the paired app function
   has the same instruction count and string set, and the ONLY opcode
   differences are `GetByIdShort->GetById` / `PutNewOwnByIdShort->PutNewOwnById`
   (regenerator's 209-instr IIFE: 4 + 7). Across the 16 packages the app's
   functions matching the small compile go **344 -> 629 of 630** when width
   variants are folded to one mnemonic (jump `*Long` left alone).
2. **Baseline subtraction removes exactly the functions that match (cause d).**
   The `react-native-foundation@0.72.17` baseline is an RN app bundle, so it
   already contains RN's own npm dependencies. Every width-STABLE function of
   those packages hashes identically in scaffold and foundation and is
   subtracted; only width-SENSITIVE ones survive (regenerator 126 raw -> 22).
   The residual is therefore precisely the set guaranteed not to match an
   app of RN size. On `truth/index.android.hbc`, 100% of the app's functions
   are in the baseline union for 14/16 packages (normalize-colors 11/14,
   virtualized-lists 245/250).

Per-cause, 16 refused packages on `truth/index.android.hbc` (react-native
itself excluded): (d) all 16; (c) explains the surviving residual for 9
(stacktrace-parser, regenerator, event-target-shim, base64-js, whatwg-fetch,
normalize-colors, deprecated-rn-prop-types, prop-types, memoize-one); 5 have
no package function left at all (invariant, nullthrows, abort-controller,
use-sync-external-store: residual = scaffold global/entry only; react: 0 of
131); (a) wrong entry for 1: promise's signature is `require("promise")` ->
`lib/*` (11 modules) while RN imports `promise/setimmediate/*` (3 modules),
6/48 reproduced, 13 fuzzy-only hits are the near-identical lib twins;
virtualized-lists' scaffold pulls in all of react-native (4,165 raw), its
residual is RN-context noise (1/27 reproduced). (b) and (e): 0.

**Recommended fix (two parts, both needed).** (1) Fold operand-width
variants in `sig-normalise.ts`/`fingerprint.ts` exact and fuzzy text (a
sigdb format change: bump schema, `--refingerprint` the DB from its
hbc-cache on a build host). Alone it moves rn-template ~0 - folded residuals collapse
INTO the baseline - but it fixes ~45% of functions (286/630 here) that
currently cannot match any large app for every package. (2) Subtract from a
package only functions the baseline owns through a DIFFERENT package (the
foundation build's module->package attribution), or keep foundation-shared
functions flagged, like `factoryIsBaseline`, as matchable evidence. With
both, 15 of the 16 should carry full exact coverage (promise also needs
sub-path entries, e.g. every `exports`/file the foundation imports).
Confidence high for (c)/(d) (reproduced offline); recall movement projected.

#### Literal-buffer strings are evidence, not hash input (2026-11-09)

v98-late/v99 build `{ k: "x" }` with `NewObjectWithBuffer` and no `LoadConstString`, so strings that live only in object/array literal buffers were missing. `functionStringEvidence` (`src/deps/fingerprint.ts`) adds the string keys and values of `NewObjectWithBuffer*` (v<=96 key/value buffers, v>=97 shape table + literal buffer) and `NewArrayWithBuffer*` to a module's `stringConstants` (guess/seams/sizediff evidence). The per-function `stringSetHash`/`stringCount` stored in signature DBs still come from `functionStrings` (`LoadConstString` operands only), so hash scheme 2 is unchanged and no DB needs a re-fingerprint; `tests/gate/deps/bugs-2026-11-08-objlit-strings.test.ts` pins scheme-2 digests on committed fixtures. Folding literal strings into the hash would be scheme 3.

#### Hash scheme 2: width folding + ownership-aware subtraction
**Design.** (1) `sig-normalise.ts` `foldOperandWidth` drops a `Short` /
`Long` / `LongIndex` suffix (Hermes' own MIT `BytecodeList.def` naming) from
every opcode WITHOUT an `addr` operand, in both the exact and fuzzy text; jump
`*Long` variants stay (their width is the function-local jump distance). The
operand values those widths encode are table indices and never entered the
hash. (2) `build-baselines.mjs` now records `owner` per baseline function
(Metro source map -> `__d()` module -> npm package, `truthFromMap`, which
learned Metro's INDEX maps and multi-line modules for RN 0.87;
`baseline-owners.ts` spreads a module's owner over every closure it creates).
`subtractBaseline` (both `confirm.ts` and the bulk twin) keeps a baseline
function only when EVERY recorded owner is the package being fingerprinted;
another package's, unowned (polyfills, global, pre-LB1 baselines) or
two-owner functions are subtracted exactly as before. Chosen over "keep
shared functions flagged as matchable evidence" because a flag keeps the RN
polyfills/runtime that every scaffold contains, and those would match every
RN app for every package; ownership keeps only code the foundation itself
attributes to that package, so the only new evidence is the package's own
code. (3) Format: `SigDbFile.hashScheme: 2`. `loadSignatures` drops a
package's scheme-1 entries once any scheme-2 entry of it is loaded (J4-style,
applied before J4's rule); scheme-1 files of OTHER packages still load but
are scored only against the target's scheme-1 hashes (`FingerprintResult.
legacyExactHashes`, "1:"-prefixed keys in every `match.ts` map). A plain
union of both schemes was tried first and measured WRONG: scheme-1 files
still hold width-shifted copies of RN code their scheme-1 baselines could not
subtract, and folded target hashes matched them (stack / gesture-handler /
reanimated "confirmed" on rn-template - caught by `robustness.test.ts`).
The sqlite layer has no scheme column yet and refuses scheme-2 writes; the
commonality index is version 3 (a version-2 index loads empty). The
committed shared DB (`tools/pkgsig/db`, scheme 1, v1) is left as is: its
22 entries are exactly the bulk entries with NO compiled `.hbc` in the build host's
`hbc-cache` (built before the cache existed), so they cannot be
re-fingerprinted offline; under the per-package supersede rule a scheme-2
DB hides them wherever it has another version of the package.

**Measured** (a build host; candidate-closure DB: every hbc-cache version of every
blind candidate of both fixtures plus their npm dependency closure, 644 hbc94
+ 1068 hbc98 files, `tools/deps/lb1-candidate-closure.mjs`, then J4
`dep-subtract.mjs` offline; before = the v2 bulk DB; both runs also load the
committed shared DB; scored by `scoreAgainstTruth`; ceiling = truth package
with a signature at that HBC version AND derived as a candidate):

| bundle | confirmed | falsePositives | recall all / direct | ceiling | bar losses |
|---|---|---|---|---|---|
| rn-template `index.android.hbc`, before | 2 | [] | 10.0% / 100% | 18/20 | 16 |
| rn-template `index.android.hbc`, after | 13 | [] | 65.0% / 100% | 18/20 | 5 (invariant, nullthrows, scheduler, memoize-one, use-sync-external-store) |
| rn-template `index.android.debug.hbc`, after | 11 | [] | 55.0% / 100% | 18/20 | 7 |
| react-navigation-example.hbc, before | 12 | [] | 16.0% / 20.0% | 33/75 | 21 |
| react-navigation-example.hbc, after | 15 | ["event-target-shim"] | 18.7% / 23.3% | 32/75 | 18 |

The one "false positive" is a TRUTH defect, not a signature one:
`event-target-shim` IS in the held-out app (module 206,
`node_modules/event-target-shim/dist/event-target-shim.mjs`, pulled in by
`abort-controller`), but the committed `deps-truth.json` was generated by the
pre-fix `truthFromMap`, which skipped the 8 multi-line `__d()` modules; the
fixed generator adds exactly those 8 modules and one package,
`event-target-shim` (docs/BUGS.md). Against corrected truth the held-out run
is 15/15 correct, recall 19.7% (before 15.8%). The held-out app loses 3
packages it had (react-native-gesture-handler, react-native-screens,
react-native-safe-area-context): their matching versions (3.0.2 / 4.26.2 /
5.7.0) are among the 22 with no compiled `.hbc`, so the partial scheme-2 DB
supersedes them - a rollout gotcha, not a matching one: a package must be
re-fingerprinted for all its versions or none. The six rn-template modules
(152/192/223/225/414/429) attribute to `react`, `ambiguousOwnerHash` false,
identically before and after under this DB (their G4 refusal is measured
against the committed shared DB, which this change leaves on scheme 1).
Full-DB refingerprint: build owner baselines per (scaffold, hbc) with
`build-baselines.mjs`, then `build-one.mjs ... --refingerprint` over every
hbc-cache entry (1,712 jobs took 29 s at `xargs -P 30`, so ~71.5k is ~20 min
on a build host), then `dep-subtract.mjs <raw> <out> --cache-dir <dep-cache>` (no
registry fetches for these packages: 0 dep-cache misses).

#### Scheme-2 rollout
The whole bulk DB was re-fingerprinted under hash scheme 2 on a build host into
`db-v3` (28 GB, 71,571 files; `db-v3-raw` is the pre-J4 twin,
`db-v2` and `db` were not touched). Steps and numbers:

1. **Gap fill.** The committed shared DB has 40 package entries; **21** of
   them (not 22: the earlier count included a baseline) had no compiled
   `.hbc` in `hbc-cache` (`@react-navigation/{material-top-tabs 8.0.0-alpha.49,
   native 8.0.0-alpha.44, stack 6.4.1 x2 + 8.0.0-alpha.53}`, `@reduxjs/toolkit
   1.9.7` x2, `axios 1.20.0` x2, `immer 10.2.0` x2, `react-native-gesture-handler
   2.32.0` x2 + 3.0.2, `react-native-reanimated 4.5.3`, `react-native-safe-area-context
   5.7.0`, `react-native-screens 4.26.2`, `react-redux 8.1.3` x2, `zustand 4.5.7`
   x2). Built with `build-one.mjs` (non-refingerprint, 8 scaffold-slot
   copies, registry `npm install`): 14 first time, **7 failed for two build-one
   limitations** and were rebuilt with a scratch variant (uncommitted) that
   (a) appends the package's peer dependencies to the `npm install` line
   (`build-one` uses `--legacy-peer-deps`, so `@react-navigation/native`,
   `react-native-worklets` etc. are never installed and Metro cannot resolve
   them: `@react-navigation/stack` x3, `material-top-tabs`, `reanimated`) and
   (b) raises hermesc's `spawnSync` `maxBuffer` (axios x2 died with
   `ENOBUFS`). All 21 then compiled and are in `hbc-cache`. **Follow-up:
   build-one should take these two fixes**; until then any peer-heavy package
   is a silent hole in a from-scratch rebuild.
2. **Refingerprint.** Baselines rebuilt (owner-annotated, 4 x 3 files, from
   scaffold-slot copies). 71,571 `hbc-cache` jobs, `xargs -P 30`: 71,542 ok
   and 29 failed on the first pass, all `timed out waiting for index lock`
   (contention on `db-v3-raw/.index.lock`); the 29 were re-run serially, all
   ok, so **71,571 / 71,571 ok**. Wall time was **80 min, not the ~20 min
   estimated** (heavy host load; the 1,712-job measurement
   did not scale linearly). `dep-subtract.mjs` (copy of `dep-cache`): 186 s,
   22,278 packages, 71,571 files written, 21,430 skipped (no dependencies),
   1,121 unresolved dependency edges over 731 package@versions (mostly `npm:`
   aliases and range misses; those files are written with the dependencies
   that DID resolve). 103 `dep-cache` entries were fetched from the registry
   (the registry cost of the 21 gap packages' closure).
3. **Truth.** `tools/deps-truth.mjs` `truthFromMap` (fixed) was re-run on the
   held-out fixture's source map (the fixture's map + bundle are the only
   inputs; the original workspace tree is gone). It adds modules 54, 206, 231,
   249, 1108, 1166, 1262, 1281 (1773 -> 1781) and exactly one package,
   `event-target-shim` (75 -> 76). `react-native-drawer-layout` / `-tab-view`
   and the 10 `@react-navigation/*` workspace packages are unchanged.
   `versions`, `direct` (null) and `transitiveOf` are package.json-derived and
   cannot be recomputed from a map alone: they are carried over from the old
   file, plus one hand-added edge, `event-target-shim` <- `abort-controller`
   (abort-controller declares it as a dependency). The old file is kept as
   `deps-truth.pre-sigfix.json` beside it (both gitignored).
   **rn-template's truth was NOT regenerated**: its source map is not on disk
   anywhere and rebuilding it from the registry gives different transitive
   versions and a different `.hbc` sha (its BUILD.md); the file is unchanged
   and its 20 packages carry no multi-line-module gap that any measurement
   has exposed (0 false positives, below).
4. **Measured** (a build host, `XDG_CACHE_HOME` -> `db-v3`, blind `runDeps` +
   `scoreAgainstTruth`, sha pins matched; ceiling = truth package with a
   signature at that HBC version AND derived as a candidate):

| bundle | confirmed | falsePositives | recall all / direct | ceiling | bar losses | no signature | in DB, never a candidate |
|---|---|---|---|---|---|---|---|
| rn-template `index.android.hbc` | 13 | [] | 65.0% / 100% | 18/20 | 5 (invariant, nullthrows, scheduler, memoize-one, use-sync-external-store) | 2 | 0 |
| rn-template `index.android.debug.hbc` | 11 | [] | 55.0% / 100% | 18/20 | 7 (the 5 + promise, abort-controller) | 2 | 0 |
| react-navigation-example.hbc, NEW truth (76) | 15 | [] | 19.7% / 23.3% | 34/76 | 19 | 31 | 11 |
| react-navigation-example.debug.hbc, NEW truth | 15 | [] | 19.7% / 23.3% | 34/76 | 19 | 31 | 11 |
| react-navigation-example.hbc, OLD truth (75) | 15 | ["event-target-shim"] | 18.7% / 23.3% | 33/75 | 19 | 31 | 11 |

   Held-out bar losses: react-native-gesture-handler, invariant,
   @react-native/normalize-colors, nullthrows, stacktrace-parser, promise,
   base64-js, @react-native/virtualized-lists, memoize-one, react-native-worklets,
   react-native-is-edge-to-edge, @react-native-async-storage/async-storage,
   @react-navigation/core, @react-navigation/routers, nanoid,
   react-native-safe-area-context, use-sync-external-store,
   react-native-screens, react-freeze. In the DB but never a candidate: react-is,
   query-string, decode-uri-component, fast-deep-equal, escape-string-regexp,
   expo-status-bar, expo-blur, react-native-pager-view, @tanstack/react-query,
   @tanstack/query-core, standard-navigation. Against the corrected truth
   the held-out run is 15/15 correct. The full-DB numbers equal the
   candidate-closure numbers of the table above (confirmed 13 / 11 / 15), so
   the closure was a faithful stand-in; the 3 packages the partial DB lost
   (gesture-handler, screens, safe-area-context) are back as candidates
   (ceiling 32 -> 34, +event-target-shim) but still lose at the confirm bar,
   which is the next lever, not coverage. Extraction side:
   `hbc2js export --substitute safe` on the held-out release file substitutes
   **4** packages (flow-enums-runtime, regenerator-runtime, scheduler,
   whatwg-fetch; 2m28 on a build host).

**BUILDONE1 (fix for the two build-one holes above).** `build-one.mjs` now takes
its npm/`maxBuffer` decisions from `tools/pkgsig/bulk/install-plan.mjs`: strict
`npm install --ignore-scripts` first (installs peer dependencies), and
`--legacy-peer-deps` only as a fallback when strict resolution fails -- the same
policy as `confirm.ts installCandidate`, chosen over the scratch variant's
explicit-peer-list env var because it needs no per-package knowledge. All piped
children (npm, metro, hermesc) get a 1 GiB `maxBuffer` (axios `ENOBUFS`). Verified
on a build host (hbc98, fresh ScaffoldRN87 copy): `@react-navigation/stack 6.4.1` and
`axios 1.20.0` both build ok. Residual: a package whose strict install fails
still loses its peers via the fallback. Tests: `tests/gate/deps/buildone.test.ts`.

### Informed confirm mode (`hbc2js deps --known`)

A blind-vs-informed benchmark compares: BLIND is today's `hbc2js deps` (no candidate list given);
INFORMED is given the app's own true candidate list (names + versions, from
a package.json or lockfile — never the truth/oracle file used to score it)
and only has to CONFIRM each one. Two premises were checked before building
anything.

**Premise 1 (cached tarball set) — moot, see premise 2.** Premise 2 made a
tarball cache unnecessary for what's actually deliverable offline (below),
so no tarball-caching fixture prep was done.

**Premise 2 (ordering inversion) — CONFIRMED, worse than suspected, and is
this item's headline finding.** `src/deps/confirm.ts`'s existing `--confirm`
stage (D17a stage 4) does NOT literally read J4's bulk signature DB — it
fingerprints a candidate fresh, on demand, every run. But it is structurally
incapable of running offline at this fixture's scale regardless: `installCandidate`
and `ensureScratchProject` (`src/deps/confirm.ts`) call bare `npm install`
with no injectable local registry/cache — confirming ONE candidate needs a
full scratch RN scaffold (`react-native@<version>`, `@react-native-community/cli`,
`@react-native/metro-config`, `react`, all resolved from the registry) PLUS
the candidate's own FULL transitive dependency tree resolved from the
registry, THEN a real Metro bundle + `hermesc` compile. There is no
"--offline / --cache-dir" escape hatch anywhere in that file. Populating a
local mirror for this is not "cache N tarballs" (premise 1's framing) — it's
mirroring npm registry metadata plus every transitive dependency of 75+20
packages, open-ended and unbounded by the truth list's own size. That is
out of scope for one item and was not attempted.

**What was built instead, and why it's honest, not a dodge.** A new,
genuinely offline informed path: `hbc2js deps --known <file>`
(`src/deps/known.ts` parses the input; `runInformedDeps`, `src/deps/index.ts`)
restricts `loadSignatures`'s existing evidence-directed candidate filter
(`candidates.ts`) to the GIVEN package names instead of a
bundle-string scan, then runs the exact same `matchInventory`/`buildReport`
scoring the blind path uses. A match can therefore never be attributed to a
package outside the given list — informed precision is **100% by
construction**, not something that needed tuning to hit. Per known package,
the verdict is `confirmed` (tier high, same bar `confirmedDeps` always
used), `refused` (a signature loaded and scored but stayed below the bar —
real and rare: `react-native-worklets` on the held-out app, medium tier),
or `not-found` (no signature file for that package name in ANY loaded DB
layer, at any version — the D17a-stage-4-shaped gap this item exists to
surface). This deliberately does NOT go through `confirm.ts`'s `--confirm`
stage at all; it's a different, narrower, always-offline confirm path.

**Measured, offline, both fixtures (`tests/gate/deps/informed-confirm.test.ts`,
`tests/sweep/deps/informed-vs-blind-react-navigation.test.ts`):**

| fixture | truth pkgs (direct) | blind confirmed | informed confirmed | informed refused | informed not-found | gap (informed - blind), recall of all |
|---|---|---|---|---|---|---|
| rn-template-0.72, `index.android.hbc` | 20 (2) | 2 | 2 | 0 | 18 | 0.0 points |
| react-navigation-example.hbc (release) | 75 (60) | 10 | 10 | 1 | 64 | 0.0 points |
| react-navigation-example.debug.hbc | 75 (60) | 10 | 10 | 1 | 64 | 0.0 points |

**The gap is 0.0 points on every fixture measured — informed mode, built the
way it's actually deliverable offline today, confirms exactly what blind
already confirms, nothing more.** This is not informed mode being useless;
it is direct, measured proof of premise 2: even GIVEN the true candidate
list, this tool can only confirm a candidate whose signature already exists
in a loaded DB layer, and today only ~16-20% of either fixture's truth
packages have one (18/20 and 64/75 are `not-found`, not `refused` — the DB
was never asked to score them because no signature file for their names
exists at all). Growing DB coverage (J4's job) is the only lever that would
move this gap; this item's own scope (candidate-restricted scoring) cannot,
by design.

**What the 0.0 gap does and does not establish.
J7 is PARTIAL against its own acceptance, not closed.** Read carefully,
because this number is the yardstick J4 and J6 are specified to be measured
against and it is easy to draw the opposite conclusion from it.

*Established, and genuinely useful:* under the signature coverage that
exists today, knowing the app's true dependency list adds **nothing**. Blind
mode's evidence-directed DB filter (the bundle-string scan) is
already loading every signature that could match — the informed filter,
driven by the true names instead, found not one additional package. So the
blind filter is exonerated: it is not where recall is lost. Recall is lost
because 64/75 (held-out release `.hbc`) and 18/20 (rn-template
`index.android.hbc`) truth packages have **no signature file in any DB layer
at all**. That is a real result and it does point at J4.

*NOT established:* the informed ceiling this item set out to measure. Informed mode was specified as the D17a **confirm stage** — fingerprint
each given candidate on demand from its own tarball (no registry). That mechanism was not built, for a sound reason recorded above
(`confirm.ts`'s `installCandidate`/`ensureScratchProject` need a full scratch
RN scaffold plus each candidate's whole transitive tree from the registry,
then a Metro bundle and a hermesc compile, per candidate). What shipped
instead restricts the *existing* DB load to the known names, so it can only
ever confirm a package that is **already fingerprinted**. Therefore:
- 0.0 is a **floor under today's coverage**, not a ceiling. Do not read it as
  "dependency knowledge buys nothing" — it buys nothing *yet*, because the
  tool cannot act on the knowledge for an unfingerprinted package.
- The informed ceiling and J4's payoff are close to the same quantity
  (fingerprint-on-demand is J4's bulk build done lazily), so J4 cannot be
  scored against this 0.0 as if it were an independent target.
- Measuring the real ceiling needs a confirm path that fingerprints one
  package offline from a tarball without scaffolding a whole RN app. That is
  the concrete follow-up, and it is a prerequisite for J7's acceptance
  ("informed recall is the ceiling the blind path is chasing") to be met.

**Reconstruction ceiling (`hbc2js export --substitute safe`, informed vs
blind `depsReport`, `--tier flat` for speed):** identical between blind and
informed on both fixtures — rn-template: 0 substitutions either way (429
vendor / 2 app / 4 unclassified modules; blocked by `multi-entry-package`
and `ambiguous-owner`, the same S1-S4 boundary reasons regardless of confirm
tier). Held-out app (release): **1 substitution either way**
(`@react-native-async-storage/async-storage`, 6 modules) — this corrects
an earlier figure of "ZERO" predates the 8d landing above;
1 is the current, measured number. 1251 vendor / 345 app / 180 unclassified
modules; blocked by 7 `multi-entry-package` + 5 `ambiguous-owner` rows (the
per-package boundary shapes — react-native 165 boundary modules,
`@react-navigation/stack` 69, etc. — are not re-derived here). **The J6 vendored-count gap does not move
between blind and informed because the blocker isn't recall at all — every
package informed confirms beyond blind (none, on these two fixtures) would
still need to clear S1-S4's boundary analysis, which is J6's problem, not
J2/J4's.** The fourth number asked for — bytes of app code
exported vs bytes of ORIGINAL app source — was not measured: neither
fixture retains its original source tree locally (rn-template was built in
a scratch dir outside this repo per its own BUILD.md and only the compiled
`.hbc`/`.bundle` were copied in; the held-out app's `fetch.sh` clones an
unpinned upstream HEAD and re-running it would score a DIFFERENT app
against this fixture's truth) — getting it needs
new fixture prep (re-scaffolding rn-template at its pinned 0.72.17 version,
which IS reproducible, unlike the held-out app) left to a follow-up.

### Bulk sigdb v2: dependency-aware subtraction
**The mechanism (I6, folded into this item).** A package's raw fingerprint
always included every function its own npm dependencies contribute too —
`baseline-subtract.mjs` only ever subtracted the toolchain/react/react-native
baseline, never a package's OTHER dependencies — which is the documented
root cause of the false "ambiguity" the G4 series. **Verified against
the live npm registry, not assumed:** the actual mechanism is
`peerDependencies`, not `dependencies` — `@react-navigation/stack@8.0.0-
alpha.53`'s `dependencies` field is only `{use-latest-callback,
@react-navigation/elements}`; `@react-navigation/native` is a
`peerDependencies` entry. Metro bundles a resolved peer exactly like a
regular dependency (the bulk build's own scaffold resolves peers into
`node_modules` too), so a subtraction pass reading only `dependencies`
missed the dominant real case — a first attempt at this task found exactly
that (stack's `subtractedDependencies` came back empty on a real run).
`tools/pkgsig/bulk/dep-subtract.mjs` fetches `dependencies` +
`peerDependencies` + `optionalDependencies` (never `devDependencies` — not
bundled) for every in-DB `package@version`, resolves each declared range
against the other in-DB versions of that dependency, topologically sorts so
a dependency is always processed before its dependent, and subtracts each
resolved dependency's own (already-subtracted) function hash set. **Directly
measured, real data:** `@react-navigation/stack@8.0.0-alpha.53__hbc98`
totalFunctions 5805 → 4721 (1084 functions removed, 123/1186 modules
flagged `factoryIsDependency`), `subtractedDependencies` correctly names
`react-native`, `react-native-screens`, `@react-navigation/native`,
`react-native-gesture-handler`, `react-native-safe-area-context` — all five
are real `peerDependencies` entries, not fabricated.

**v1/v2 compatibility.** `SigDbFile.subtractedDependencies?: string[]`
(`src/deps/sigdb-types.ts`) is the on-disk v2 marker, present (possibly
`[]`) on every file this pipeline writes, absent on every pre-J4 file.
`src/deps/db.ts`'s `loadSignatures` now treats the mere presence of a v2
entry for a package name (any version, any layer) as superseding every v1
entry for that same package, even across layers — otherwise a fetched v2
release could still lose match collisions to a contaminated v1 copy sitting
in, say, the repo's own committed `tools/pkgsig/db/` starter set. Test-first:
`tests/gate/deps/db.test.ts` gained a case proving this (fails against the
old `loadSignatures`, passes after).

**The population (chosen independently of the fixtures).** Rather than a fresh scrape, this landing
reused and fixed the D17c bulk build already run on
a build host (`docs/specs/15-sigdb-schema.md`'s own ground truth):
round 1's static ~3,000-package "most relevant to React Native apps" list
(`tools/pkgsig/bulk/packages.json`, hand-curated, not fixture-derived) plus
round 2b's registry-driven top-N-by-downloads list ("Round 2b" above,
`candidates.mjs --registry`) — together 2,159 distinct package names /
71,300 signature files, genuinely independent of either truth fixture.
Round 2's small 92-package addition DID read this repo's own truth fixtures
(`candidates.mjs`'s source (a) — see that file's header) — checked package
by package against the held-out fixture's 75 truth packages: all but 4
(`@react-native/assets-registry`, `@react-native/normalize-colors`,
`@react-native/virtualized-lists`, and half of `nullthrows`'s two reasons)
were ALREADY in round 1's independent list, so round 2's read of the
truth file did not put them there — the whole `@react-navigation/*` family
needed for this fixture, for instance, was already in round 1 before round
2 ever ran. Those 4 packages are real `@react-native`-scoped subpackages
any reasonable "RN ecosystem" list would include regardless; none of them
end up confirmed either way in the measurement below, so this residual
overlap does not affect the reported numbers. Additionally: this task
merged the repo's own committed 40-file curated starter set
(`tools/pkgsig/db/`, exact-version-pinned against both fixtures already)
into the bulk build's input **before** running dependency-subtraction, so
cross-set dependency edges (e.g. the held-out fixture's exact
`@react-navigation/stack@8.0.0-alpha.53`, which round 1/2b never
fingerprinted at all) resolve too — this merge is itself fixture-informed
(the curated set exists because two prior tasks pinned exact fixture
versions), so the exact-version stack/native/material-top-tabs entries in
the measurement below are not "independent of the fixtures" in the same
sense as the 2,159-package bulk population is; recorded here rather than
silently blended in.

**A second, real, pre-existing bug this measurement surfaced (not
introduced by this task): 353 of the 71,300 bulk files never had baseline
subtraction run at all** (`subtractedBaselines: []`, `totalFunctions ==
rawFunctionCount`) — exactly the documented issue-#14 finding under "The
D17c bulk DB" above, this time hit fresh by working directly
against the bulk build directory instead of through `fetch-db.sh` (which always
runs `filter-unsubtracted.mjs` after extracting an archive — this
work never extracted an archive, it read the build directory directly, so it
never got that automatic quarantine). First symptom: layering the raw
bulk-v2 DB against `rn-template-0.72` dropped confirmed-tier precision from
100% to 22.2% (`@react-native-clipboard/clipboard@1.11.1__hbc94` alone
carries all 4,201 unsubtracted functions — react-native's own core modules
exact-hash-collided against it). Fixed by running
`node tools/pkgsig/filter-unsubtracted.mjs <dir>` against the v2 output
before use (quarantined exactly 353 files, restoring 100% precision) —
**anyone building or rebuilding this bulk DB directly (not via
`fetch-db.sh`) must run this quarantine step explicitly; it is not implicit
in `dep-subtract.mjs` itself** (deliberately — quarantine is an ingestion-
time policy per that script's own header, not a `loadSignatures` policy).

**Measured, offline, both fixtures, `tools/deps-truth.mjs`, v2 DB layered as
the user-cache directory (`XDG_CACHE_HOME`) — the realistic fetch-on-demand
deployment shape, not `--sigdb`'s always-exhaustive project-layer load,
which would `JSON.parse` all 71,300/~28 GB of files per run:**

| | rn-template-0.72 before | after | held-out (release) before | after |
|---|---|---|---|---|
| confirmed (count) | 2, 100% precision | 2, 100% precision | 10, 100% precision | 10, 100% precision |
| recall (of all / of direct) | 10.0% / 100% | **10.0% / 100%** (unchanged) | 13.3% / 16.7% | **13.3% / 16.7%** (unchanged) |
| per-module correct (count) | 334/432 (77.3%) | 333/432 (77.1%) | 407/1547 (26.3%) | 403/1547 (26.1%) |
| per-module wrong, by instr weight | 2684/92227 (2.9%) | 2752/92227 (3.0%) | 81080/292497 (27.7%) | **81049/292497 (27.7%)** (unchanged) |

**Acceptance NOT met, reported plainly rather than padded.** The
targets (held-out direct recall 17%→≥80%, wrong-by-weight 27%→<5%,
rn-template recall 10%→≥80%) are not reached — confirmed-tier recall does
not move at all on either fixture, and wrong-by-weight barely moves (and on
rn-template moves very slightly the wrong way — new bulk-DB coverage can
introduce a new tied/losing collision even when correctly subtracted; not
chased further, one module's worth of noise). Root-caused, not left a
mystery:
1. **Recall is capped by candidate derivation and match-confidence
   thresholds, not by contamination.** Probed directly (`matchReport.packages`
   for the held-out fixture's specific misses): `nullthrows`, `base64-js`,
   `abort-controller`, `memoize-one`, `stacktrace-parser`, `whatwg-fetch` —
   present in the v2 DB (confirmed: 20 versions each) — never even become a
   candidate at all, because their package-name string never appears
   literally anywhere in the bundle's own strings
   (`src/deps/candidates.ts`'s evidence-text scan — a
   pre-existing, out-of-scope limitation for tiny/generic packages with no
   distinctive string trace). Others (`invariant`, `promise`, `scheduler`)
   DO load but only reach `none`/`low` tier — present, but not confirmable
   at the fingerprinted version(s). Growing the DB's package COVERAGE, which
   is what this task did, cannot fix either limitation; J4's own scope
   (dependency-aware subtraction) was never going to move this number, and
   in retrospect the acceptance target should not have been set against a
   lever this task doesn't pull.
2. **Wrong-by-weight on the held-out fixture is dominated by a DIFFERENT,
   already-diagnosed mechanism dependency-aware subtraction correctly does
   NOT touch.** The G4d Gotcha above found `react-native-gesture-handler`'s
   collision with `@react-navigation/stack` is a shared generic Babel/
   regenerator-runtime helper, not true containment — confirmed again here:
   modules 2/4/5 (truth `react-native-gesture-handler`, reported
   `@react-navigation/stack`, basis `exact`) are UNCHANGED before/after this
   task's fix, because that collision was never a declared-dependency edge
   to begin with (subtracting stack's real peer deps, which this task does
   correctly, cannot remove code stack and gesture-handler each
   independently inline). This fixture's wrong-mass is apparently dominated
   by this second mechanism, not the first — a different root-cause mix
   than first assumed.

**J7 prerequisite, checked first as instructed (answer: no missing
prerequisite).** `tools/pkgsig/bulk/build-one.mjs` already fingerprints one
package properly and does NOT share `confirm.ts`'s unbounded-install
problem: it runs `npm install <pkg>@<version> --ignore-scripts` in a shared
scaffold slot (resolving the FULL transitive tree, including peers once
npm/the app's own install would resolve them), then a real Metro bundle +
`hermesc` compile — this is exactly what a correct offline single-package
fingerprint needs, and is the reason this task could reuse the existing
71,300-file build at all rather than needing new infrastructure. `confirm.ts`
instead uses `npm pack` (grabs only the target's own tarball, never its
dependencies), which is the actual defect J7 found. **Closing J7 for real is
wiring `confirm.ts`'s informed-confirm path to `build-one.mjs`'s
install-and-bundle approach instead of `npm pack`** — not attempted here,
follow-up.

**Expensify (J3): measured 2026-11-08.** The bundling attempt that previously
failed (react-native-worklets/watchman race) was made to work by retrying
`react-native bundle` until it succeeds (each run leaves more `.worklets/`
files); recipe, pinned commit `12a92bd3...` and hashes in
`tests/fixtures/bundles/expensify-app-0.86.0/BUILD.md`, truth in that
directory's `deps-truth.json` (288 packages, 91 direct, from the source map
via `tools/deps-truth.mjs`). Blind offline `runDeps` + `scoreAgainstTruth`
against db-v3 on our own hermesc-98 build of that bundle (sha pin matched),
same columns as the held-out table above:

| bundle | confirmed | falsePositives | recall all / direct | ceiling | bar losses | no signature | in DB, never a candidate |
|---|---|---|---|---|---|---|---|
| expensify-app.hbc (own build) | 155 (83 TP) | 72 | 28.8% / 27.5% | 97/288 | 27 | 154 | 37 |

Confirmed-tier precision is 53.5% here (react-navigation: 15/15), so a
threshold change that looks safe on react-navigation must also be checked
against these 72 false positives (e.g. `safe-buffer`, `process`, `uuid`,
`readable-stream`, `d3-*`, `victory-*`, `core-js`, `util`, `url`, `assert`;
many are version-less polyfill/utility names or packages whose code is
shared with a differently-named truth package). Version mismatches: 251
(confirmed lists many versions of one package). Guessed tier: 9 reported,
3 correct. The bundle is not byte-reproducible (95-byte delta between
builds), so truth is pinned to one `.hbc` sha.

**Offline false positives on J3, by mechanism (corpus-offline-precision,
2026-11-08).** For each of the 72 false positives above, the target modules
its signature matched were looked up in the J3 truth (source map), to see
which package really owns them:

| mechanism | FPs | examples | status |
|---|---|---|---|
| module hits on J4 dependency-flagged modules (`factoryIsDependency`) counted as the package's own | 14 | `victory-stack` (130 module hits, 0 function hits, all lodash/d3), `victory-chart/-pie/-shared-events`, `d3`, `d3-contour`, `util`, `bl` | fixed |
| signature embeds a copy of another package that is in the app, not removed by dependency subtraction (undeclared dependency, Node built-in polyfill, or a transitive dependency) | 46 | `buffer`+`ieee754` copy: `safe-buffer`, `sax`, `obuf`, `encoding`; es-shim chain (`es-errors`, `call-bind`...): `assert`, `is-typed-array`, `url`; `@babel/runtime` helpers: `bucket`, `plaid`, `vaul`; lodash: `dagre`, `victory-core`, `cubic` | open (BUGS) |
| react-native code left in the signature (baseline gap) | 2 | `@react-native-firebase/auth`, `/firestore` | open |
| matched code the truth places in app code or in another package's generated code | 10 | `uuid`, `process`, `stackframe`, `swiper`, `culori` | re-diagnosed: see "Residual offline false positives on J3" |

The fix: `scorePackage` (`src/deps/match.ts`) no longer counts a module
flagged `factoryIsDependency` as a module hit, and the two fuzzy module
indexes skip it as well. `dep-subtract.mjs` already removes such a
module's factory function and keeps the module only so the module graph
stays complete. The module still counts in `moduleTotal`. Removing it
there too was measured and rejected: some packages then dropped below
three modules and qualified for the tiny-package path, which added
`react-shallow-renderer` as a false positive on react-navigation-example.
Result: Expensify 155 confirmed / 72 FP / recall 28.8% became 139 / 58 /
28.1% (precision 53.5% to 58.3%). Three true packages were lost (`css-tree`,
`htmlparser2`, `d3-time`): their only module evidence was on modules that
were flagged as dependency code. react-navigation-example stayed at
17 confirmed, 0 FP, recall 22.4%. The 46 remaining embedded copies can't
be told apart from the real package by hash ownership: `buffer` (true) and
`safe-buffer` (false) match the same 72 functions. Two other rules were
measured and rejected because they cost recall: a lower ambiguity cutoff
(`AMBIGUOUS_OWNER_THRESHOLD` 4: Expensify 20 FP but 74 TP; react-navigation
recall 22.4% to 18.4%) and requiring the package's entry module to match
(drops 27 of 83 Expensify TPs and 12 of 17 react-navigation TPs). Per-module
file paths in signatures (extraction plan step 1) are the fix for that
mechanism.

On the cleaned DB (`db-v3-clean`, 71,222 files) the same fix takes Expensify
from 137 confirmed / 55 FP / precision 59.9% / recall 28.5% to 121 / 41 /
66.1% / 27.8%. react-navigation-example stays at 15 confirmed, 0 FP, recall
19.7%. The generic-word false positives in the db-match tier on the other
truth apps (`translate`, `random`, `cubic`, `persona`, `gradient`, `bucket`,
`data`, `focused`, `availability`, `reduce`) come from the embedded-copy
mechanism above. On Expensify their matched modules are `@babel/runtime`
helpers (`bucket`, `persona`, `random`, `focused`, `translate`, `data`),
lodash/date-fns (`cubic`, `availability`), `object-keys` (`reduce`) and
`color` (`gradient`). A bare string equal to a common word makes them
candidates. The embedded copy is what lifts them to "high". This fix does
not cover them. The generic words in the guessed tier (`focus`, `reject`,
`round`, `event`...) are a separate mechanism in `guess.ts` and were not
examined here.

**Module paths v1 (corpus-embedded-copy, 2026-11-09).** Signatures can
now record each module's file below `node_modules/` and each function's
module (docs/PACKAGE-SIGNATURES.md §7). A path-bearing signature is scored
on its own files only, and only its own files claim hashes, so a hash
that is one package's file and another's embedded copy goes to its owner.
Files without paths score as before. Measured on a partial overlay DB
(`db-v4-paths-partial`: `db-v3-clean` with paths transplanted onto the 834
hbc98 files of the truth and confirmed packages of both holdouts; 823
transplanted, 11 left pathless, module-path miss 0.2%):

| holdout (DB) | confirmed / TP / FP | precision | recall (direct) |
|---|---|---|---|
| Expensify J3, db-v3-clean | 144 / 90 / 54 | 62.5% | 31.2% (35.2%) |
| Expensify J3, db-v4-paths-partial | 119 / 89 / 30 | 74.8% | 30.9% (38.5%) |
| react-navigation-example 0.85.3, db-v3-clean | 15 / 15 / 0 | 100% | 19.7% (23.3%) |
| react-navigation-example 0.85.3, db-v4-paths-partial | 11 / 11 / 0 | 100% | 14.5% (16.7%) |

(`db-v3-clean` numbers are on this branch, after the main merges, so they
differ from the 121 / 41 above.) Gone from the Expensify FPs: `assert`,
`url`, `globalthis`, `safe-buffer`, `sax`, `obuf`, `encoding`,
`readable-stream`, `sha.js`, `is-typed-array`, `which-typed-array`,
`deep-equal` (26 in all). Two new FPs appear (`dfa`,
`react-native-worklets-core`), and five TPs are gained (`color-convert`,
`react-native-fs`, `react-native-image-picker`, `react-native-localize`,
`react-native-collapsible`): their hashes were shared with a package that
held a copy. The recall cost is packages that were confirmed only on their
dependencies' code: `abort-controller` (all 33 hits were on
`event-target-shim`, 0 on its own file), `hoist-non-react-statics`
(`react-is`), the es-shim siblings `define-properties` /
`es-define-property` / `hasown`, and on react-navigation-example the
workspace-built `@react-navigation/native` (module hits on its own files
15 to 2) and `material-top-tabs`. The fixture builds them from workspace
source, so their own files likely don't hash-match the npm dist (not
verified). This is the same evidence that made
`safe-buffer` a false positive. J4 dependency subtraction already treats
it as not the package's own code. Remaining Expensify FPs: lodash-es,
d3-*, victory*, `uuid`, `process`, `stackframe`... (the d3 files are among
the 11 whose transplant failed: their dependencies drifted between the
original build and the rebuild).

**Residual offline false positives on J3 (corpus-residual-fp, 2026-11-09).**
The 30 Expensify false positives left on `db-v4-paths-partial` were traced
the same way, with one correction: the inventory lists only a module's
direct closures, so 36,870 of Expensify's 98,775 functions belong to no
inventory module, and code there had looked like app code. Following
closures transitively (as `attachModulePaths` does for signatures) puts
it in other packages' pre-built dist files.

| mechanism | FPs | examples | status |
|---|---|---|---|
| generic code: an exact hash the target holds three or more times (ES-module boilerplate factories, 2-instruction empty modules, transpiler helpers inlined into single-file dist bundles) | 20 | `uuid`, `d3-geo`, `d3-hierarchy`, `dagre`, `victory`, `victory-core`, `core-js`, `asynckit`; `axios`, `ai`, `keyv`, `ocache`, `meros`, `react-plaid-link` (helpers in 17-28 target modules). Most of the hits of `lodash-es` (146 of 273; factories the target holds 1,241 times), `culori` and `swiper` are this too, but those three stay FPs on the rows below | fixed (17 of 20; `ai`, `ky`, `d3-fetch` remain) |
| copy inlined in another package's pre-built dist file (one module, so module paths cannot split it) | 4 | `process`, `stackframe` (inside `react-devtools-core/dist/backend.js`), `oboe` (`react-native-blob-util/lib/oboe-browser.min.js`), `jszip` (`localforage/dist/localforage.js`) | partly fixed: see "Forks, embedded copies and repeated hashes" |
| fork or generated-from package with identical code | 4 | `source-map-js` (= `source-map`), `whatwg-url` (= `whatwg-url-without-unicode`), `mdn-data` (`css-tree`), `lodash-es` (`lodash/lodash.js`) | partly fixed: see "Forks, embedded copies and repeated hashes" |
| small functions matching app code at one or two copies | 2 | `culori`, `swiper` (after the fix) | open |
| react-native code left in the signature | 0 | `@react-native-firebase/auth`, `/firestore` reach high in the raw match but are no longer confirmed on this branch | not reproduced |

Only one of the 11 pathless files was among the FPs (`d3-geo`, generic
mechanism). The fix: `scorePackage` (`src/deps/match.ts`) ignores an exact
hash the target holds `TARGET_GENERIC_COPIES` (3) or more times and more
than twice as often as the package itself does, as a function hit and as
a module hit. Toolchain baselines are exempt. The DB-side ambiguity check
(`AMBIGUOUS_OWNER_THRESHOLD`) cannot catch these hashes, because only the
candidate packages are loaded. Two copies stay evidence (a package
installed twice). So does a hash the package repeats itself: react-native
holds many identical small functions, and without the "twice its own
count" clause its rn-template coverage drops below 90%. That clause costs
three FPs (`ai`, `ky`, `d3-fetch`; plain 3 copies gave Expensify 10 FP).
Thresholds 4, 5, 8 and 12 gave 13, 16, 21 and 21 FP with 88 TP.

| holdout (DB) | before: confirmed / TP / FP, recall (direct) | after |
|---|---|---|
| Expensify J3, db-v4-paths-partial | 119 / 89 / 30, 30.9% (38.5%) | 100 / 87 / 13, 30.2% (37.4%) |
| Expensify J3, db-v3-clean | 144 / 90 / 54, 31.2% (35.2%) | 134 / 89 / 45, 30.9% (35.2%) |
| react-navigation-example, db-v4-paths-partial | 11 / 11 / 0, 14.5% (16.7%) | 10 / 10 / 0, 13.2% (15.0%) |
| react-navigation-example, db-v3-clean | 15 / 15 / 0, 19.7% (23.3%) | 14 / 14 / 0, 18.4% (21.7%) |

Precision on Expensify goes from 74.8% to 87.0% (partial DB). The TPs lost
were resting on generic evidence. `expo-modules-core` (react-navigation)
had three module hits, all 2-instruction empty factories the target holds
18 times. `react-native-localize` had one empty `types.js` factory (23
copies). `@react-native/normalize-colors` loses 3 of its 6 hits to
duplicates and drops to medium. On rn-template the non-baseline `react`
signature drops from high to medium: its two module hits were
`module.exports = require(dep)` factories the target holds six times.
react is still confirmed through the react-foundation baseline
(`tests/gate/deps/match.test.ts` updated). Test:
`tests/gate/deps/corpus-residual-fp.test.ts`.

**Closure ownership (deps-closure-ownership, 2026-11-09).** The module
inventory gave a module only the closures its factory creates directly.
A closure created by another closure belonged to no module, so it looked
like app code. It now follows the closure-creation graph to any depth
(`src/deps/closure-owner.ts`, shared with `SigFunction.moduleId`). A
function reachable from two factories is owned by neither; there were none
on either holdout. Unowned functions: Expensify 36,870 to 95 of 98,775
(37.3% to 0.1%), react-navigation-example 5,259 to 1,114 of 15,551 (33.8%
to 7.2%; the rest are `global`, polyfills and the prelude). Stored
signature fields don't change (docs/PACKAGE-SIGNATURES.md §7), so the DBs
need no rebuild. Scoring itself looks at every target function, owned or
not, so its numbers barely move. The one change comes from candidate
pre-selection, which now also sees the strings of deeper closures. That
adds `punycode.js` on Expensify: the same source as `punycode` (a true
dependency) published under a second name. Both match the same hashes,
like the embedded copies above.

| holdout (DB) | before: confirmed / TP / FP, recall (direct) | after |
|---|---|---|
| Expensify J3, db-v4-paths-partial | 100 / 87 / 13, 30.2% (37.4%) | 101 / 87 / 14, 30.2% (37.4%) |
| Expensify J3, db-v3-clean | 134 / 89 / 45, 30.9% (35.2%) | 135 / 89 / 46, 30.9% (35.2%) |
| react-navigation-example, db-v4-paths-partial | 10 / 10 / 0, 13.2% (15.0%) | unchanged |
| react-navigation-example, db-v3-clean | 14 / 14 / 0, 18.4% (21.7%) | unchanged |

**Forks, embedded copies and repeated hashes (corpus-precision-forks,
2026-11-09).** The false positives left after the generic-hash rule were
traced on all five truth apps (Expensify J3, react-navigation-example,
and the bluesky, rainbow and metamask own builds), by where each FP's hit
hashes sit in the target (closure-owned modules) and which other
confirmed package matches the same hashes:

| mechanism | FPs (partial DB) | examples | status |
|---|---|---|---|
| one factory hash the package repeats many times; the app holds that shape 2-18 times, under the generic rule's "twice its own count" clause | bluesky 6, Expensify 2 | `core-js`, `deferred`, `dfa`, `asynckit`, `ent`, `openai` (1-2 distinct hashes, 5-62 module hits); `mdn-data`, `d3-fetch` | fixed (`few-distinct`) except `core-js`@3.35 on the partial DB |
| copy inlined in a much larger module of another package's pre-built dist file | Expensify 2 | `process`, `stackframe` (all hits in `react-devtools-core/dist/backend.js`, 886 functions; the packages have about 70) | fixed (`container`) |
| copy inside another confirmed package's own, path-bearing file | Expensify 2 | `oboe` (21 of 21 hashes in `react-native-blob-util`), `jszip` (27 of 28 in `localforage`) | fixed on path-bearing hosts (`embedded`); still FPs on pathless DBs (rainbow, metamask) |
| one source under two names, both loaded | Expensify 1 | `punycode.js` = `punycode` | fixed when one is path-bearing (`twin`) |
| fork whose original is not a candidate | Expensify 2, metamask 2 | `source-map-js` (`source-map`), `whatwg-url` (`whatwg-url-without-unicode`) | open: the originals (`source-map`@0.6.1, `whatwg-url-without-unicode`@8.0.0-3) are in none of `db-v3-clean`, `db-v4-paths-partial`, `db-v4-paths`, so no index derived from the DB can name them; with the exact-version overlay `source-map-js` is demoted by the one-sided `twin` (corpus-twin-sourcemap) and `whatwg-url` by `embedded` on db-v4-paths-partial |
| part generic, part another package's single file | Expensify 1 | `lodash-es` (41 of 93 hashes in `lodash/lodash.js`, the rest generic factories) | open: the 41 no longer anchor (`scattered`), but tiny-module shapes the package repeats over its 450 files still match whole 2-function app modules |
| small helper functions spread over many app modules | Expensify 4 | `ai`, `ky`, `culori`, `swiper` (3-8 distinct hashes) | fixed (`scattered`) |
| a giant pre-built dist file that inlines other libraries (the package is the larger side, so `container` cannot fire) | Expensify 1 (with the population overlay) | `@babel/standalone` (one 6,176-function `babel.js`; its 71 hits are yallist, semver, buffer copies) | fixed (`bundled-dist`) |
| pathless signature holding its dependencies' code (the es-shim chain, `victory*`, `wagmi`, `typeorm`...) | rainbow ~20, metamask ~30 | `reflect.getprototypeof`, `is-regex`, `globalthis`, `define-properties` | open: needs path-bearing signatures (the full `db-v4-paths`) |

Four rules (five with `scattered`, six with `bundled-dist`, below) now lower a would-be "high" package to "medium", recorded as
`PackageScore.demotion` (`src/deps/match.ts`):

- `few-distinct`: its counted hits must be at least
  `MIN_DISTINCT_EVIDENCE_HASHES` (3) distinct exact hashes, or all of its
  own distinct eligible hashes when it has fewer (a one-function package
  fully matched stays high: `cross-fetch`, `isomorphic-ws`). Module
  factories under `minInstr` instructions (empty and re-export modules)
  still count as module hits but not as distinct evidence.
- `container`: 90% (`EXPLAINED_EVIDENCE_SHARE`) of the target functions
  carrying its hit hashes sit in target modules with more than
  `CONTAINER_SIZE_RATIO` (4) times the package's whole function count.
  A real copy of the package is its own module, about its own size.
- `embedded`: 90% of its distinct hit hashes are also hits in another
  high package's own files (path-bearing signature), and that package has
  at least twice as many. A pathless host is not trusted: its signature may
  still hold its dependencies' code (`d3-zoom` holds all of `d3-ease`, a
  true dependency).
- `scattered` (corpus-precision-residual, below): fewer than 3 of its
  distinct hit hashes sit in a target module made mostly of its functions.
- `twin`: two high packages whose hit sets each cover 90% of the other's,
  at least one of them path-bearing. The path-bearing one is kept, else a
  declared dependency (`subtractedDependencies`) of another high package,
  else the one with more distinct hits, else the first by name.
  One-sided twins too (corpus-twin-sourcemap): a package whose hits are
  90% inside a path-bearing package with more hits is demoted when that
  package outranks it by the same order. A fork that changed some functions
  hits a strict subset of the original: `source-map-js` 40 hashes, all
  among `source-map`@0.6.1's 46, so 87% of the original's set (no mutual
  cover) and under the 2x `embedded` ratio.

Rejected: the twin rule on two pathless files. It removed 14 Expensify
FPs on `db-v3-clean` and 4-5 on rainbow and metamask, but cost 6 TPs: on a
pathless DB, "same hits" is as often a package and a dependent whose
signature still holds its code (`event-target-shim` / `abort-controller` on
react-navigation and bluesky; `which-typed-array`, `is-typed-array`,
`typed-array-buffer`, `es-define-property` on metamask) as a fork. A higher
distinct-hash minimum (5) would also remove `culori` and `swiper`, but
`prop-types` (a TP on Expensify and metamask) has 3-4.

| holdout (DB) | before: confirmed / TP / FP, precision | after | TP lost |
|---|---|---|---|
| Expensify J3, db-v4-paths-partial | 101 / 87 / 14, 86.1% | 94 / 87 / 7, 92.6% | 0 |
| Expensify J3, db-v3-clean | 135 / 89 / 46, 65.9% | 131 / 89 / 42, 67.9% | 0 |
| react-navigation-example, db-v4-paths-partial | 10 / 10 / 0, 100% | unchanged | 0 |
| react-navigation-example, db-v3-clean | 14 / 14 / 0, 100% | unchanged | 0 |
| bluesky own build, db-v4-paths-partial | 37 / 29 / 8, 78.4% | 32 / 29 / 3, 90.6% | 0 |
| bluesky own build, db-v3-clean | 46 / 34 / 12, 73.9% | 43 / 34 / 9, 79.1% | 0 |
| rainbow own build, both DBs | 107 / 82 / 25, 76.6% | 106 / 82 / 24, 77.4% | 0 |
| metamask own build, both DBs | 169 / 132 / 37, 78.1% | unchanged | 0 |

Recall is unchanged everywhere (Expensify 30.2% / 30.9%, react-navigation
13.2% / 18.4%, bluesky 14.6% / 17.2%, rainbow 15.8%, metamask 17.6%). The
partial DB carries paths only for the two holdouts' packages, so rainbow
and metamask score the same on both DBs; their FPs are mostly the pathless
mechanism in the last table row and wait for the full path-bearing DB.
Test: `tests/gate/deps/corpus-precision-forks.test.ts`.

**Residual: scattered evidence (corpus-precision-residual, 2026-11-09).**
Traced against Expensify's source map, the hit hashes of `ai` (8, all in
`ai/dist/index.js`) sit in 17 target modules of `react-native-pdf`,
`expo-image`, `@rnmapbox/maps` and `react-native-nitro-sqlite`, two or
three among 50-70 functions each; `ky`'s 6 in 9 modules of
`react-native-share`, `@sentry/*`, `expo` and app code; `culori`'s 3 and
`swiper`'s 4 are tiny factory shapes (14-51 instructions) matching app
modules of 1-3 functions. A real copy is a module made mostly of the
package's functions, so a fifth rule, `scattered`, runs after `container`:
a hit hash is anchored when a target module holding it holds at least 2 of
the package's distinct hit hashes making up `ANCHOR_DENSITY` (10%) of the
module, or all of the module (one-function modules), or at least 5
(`MIN_TINY_PACKAGE_EXACT_FUNCTION_HITS`) from one of the package's own
files; fewer than 3 anchored hashes demotes, unless every distinct
eligible hash is hit. The last two clauses came from the first
measurement, which lost three TPs: `tslib` on metamask (7 of 70 helpers,
all in the 87-function `tslib.js` module: 8%), `define-properties` on
Expensify/db-v3-clean (its pathless signature holds `gopd` and
`es-define-property`, one-function modules) and `url` on rainbow
(`querystring-es3`'s one-function index). Rejected: a candidate route
rule (a package that is a candidate only as a recorded dependency of an
unconfirmed package): it removes `source-map-js` (via `css-tree`) but 12
Expensify TPs arrive the same way (`d3-*` via `d3`, `object-keys` via
`globalthis`, `ua-parser-js` via `fbjs`, `web-streams-polyfill` via
`openai`). Measured on deb (`meas.sh` / `sig-paths-work/meas2.mjs`,
offline, before = corpus-precision-forks):

| holdout (DB) | before: confirmed / TP / FP, precision | after | FPs removed | TP lost |
|---|---|---|---|---|
| Expensify J3, db-v4-paths-partial | 94 / 87 / 7, 92.6% | 90 / 87 / 3, 96.7% | `ai`, `ky`, `culori`, `swiper` | 0 |
| Expensify J3, db-v3-clean | 131 / 89 / 42, 67.9% | 128 / 89 / 39, 69.5% | `culori`, `ky`, `swiper` | 0 |
| react-navigation-example, either DB | 10 / 10 / 0; 14 / 14 / 0 | unchanged | none | 0 |
| bluesky own build, db-v4-paths-partial | 32 / 29 / 3, 90.6% | 29 / 29 / 0, 100% | `core-js`, `mammoth`, `web-streams-polyfill` | 0 |
| bluesky own build, db-v3-clean | 43 / 34 / 9, 79.1% | 42 / 34 / 8, 81.0% | `web-streams-polyfill` | 0 |
| rainbow own build, either DB | 106 / 82 / 24, 77.4% | 104 / 82 / 22, 78.8% | `define-properties`, `roarr` | 0 |
| metamask own build, either DB | 169 / 132 / 37, 78.1% | unchanged | none | 0 |

Recall is unchanged everywhere. Still open on Expensify's partial DB:
`source-map-js`, `whatwg-url` (originals not in any DB, see the table
above) and `lodash-es`. Test: `tests/gate/deps/corpus-precision-residual.test.ts`.

**Bundled dist files (corpus-precision-bundled-dist, 2026-11-09).** The
population-widening overlay (`db-overlay-pop` over `db-v3-clean`) made
`@babel/standalone`@7.29.13 a false positive on Expensify. Its signature is
one path-bearing file, `@babel/standalone/babel.js`, of 6,176 functions: a
UMD build that inlines its own yallist, lru-cache, semver and buffer. Traced
against the source map, its 71 distinct hit hashes sit in yallist's
25-function module (22 of them), buffer's (8 of 75), semver's modules and
react-devtools-core's 886-function `backend.js` (which inlines the same
libraries). No rule fired: `container` asks for target modules much larger
than the package, but here the package is the larger side; `scattered`
anchors on yallist's dense module; `embedded` and `twin` need a high host
holding 90% of its hits, and only 21 of 71 are hits of any high package
(yallist and react-devtools-core are not confirmed). On react-navigation and
bluesky main already demotes it (`scattered`); the FP seen there came from
older code. A sixth rule, `bundled-dist`, runs last (so it changes no other
rule's input), on path-bearing signatures only: a hit hash is oversized when
its own file has at least `BUNDLED_DIST_MIN_FUNCTIONS` (200) functions and
every target module holding it is under 1/`CONTAINER_SIZE_RATIO` (4) of that
file; 90% oversized demotes. One source file is one Metro module, so a real
copy of a single-file package is a target module about that file's size
(lodash on Expensify: 144 hits, `lodash.js` 579 functions, target module
524, stays high). Pathless signatures are skipped: their "file" is the
whole package lumped together, so small target modules are normal. Slimmed
signature records (deps-slim-sigs) drop the functions the app lacks, so
they now carry `slim.fileSizes` (own file sizes by moduleId); without it the
rule saw `babel.js` as a 71-function file and never fired on the CLI path.
Rejected: also requiring 90% of the hits to be hits of other high packages
(the `embedded` shape with a pathless host allowed): 21 of 71 for
`@babel/standalone`, because the libraries it inlines are often not
confirmed themselves. Gotcha: on `db-v4-paths-partial` the rule also demotes
one `d3-shape` version (10 of 10 hits oversized; that version's signature is
its UMD `dist/d3-shape.js`, while the app compiled the `src/` modules of
another version). `d3-shape` stays a TP through its other versions, but a
package whose only signature version is a UMD bundle while the app uses its
module build would be lost the same way. Measured on deb (offline,
`babel-sa/run.sh`, before = main 8c3cc77):

| holdout | db-v3-clean | db-v3-clean + pop overlay | db-v4-paths-partial | TP lost |
|---|---|---|---|---|
| Expensify J3 | 128 / 89 / 39, unchanged | 154 / 116 / 38 -> 153 / 116 / 37 (`@babel/standalone`) | 93 / 90 / 3, unchanged | 0 |
| react-navigation-example | 14 / 14 / 0, unchanged | 17 / 17 / 0, unchanged | 17 / 17 / 0, unchanged | 0 |
| bluesky own build | 42 / 34 / 8, unchanged | 49 / 41 / 8, unchanged | 39 / 39 / 0, unchanged | 0 |
| rainbow own build | 104 / 82 / 22, unchanged | 106 / 84 / 22, unchanged | 104 / 82 / 22, unchanged | 0 |
| metamask own build | 169 / 132 / 37, unchanged | 175 / 138 / 37, unchanged | 169 / 132 / 37, unchanged | 0 |

(confirmed / TP / FP.) Recall is unchanged everywhere. Test:
`tests/gate/deps/corpus-precision-bundled-dist.test.ts`.

**Path recall (corpus-path-recall, 2026-11-09).** Layering the
path-bearing `db-v4-paths` over `db-v3-clean` lost true packages that were
confirmed, on the pathless DB, by their dependencies' code inside their
signature. Traced on deb (`trace-recall.mjs`, `cmp.mjs`):

| lost TP (app) | own file in the app | where the v3 evidence was | recovered by |
|---|---|---|---|
| `abort-controller` (nav, bsky, Expensify) | `dist/abort-controller.mjs`; the signature built `dist/abort-controller.js`: 0-5 of 6 own functions exact, 3 by mnemonic shape, factory differs | `event-target-shim` (33 hits on nav), confirmed | fuzzy edge to `event-target-shim` |
| `define-properties` (Expensify) | `index.js`, all 3 own functions exact (under the tiny bar of 5) | `es-define-property`, `define-data-property`, `gopd` copies | exact edge (`has-property-descriptors`) |
| `hoist-non-react-statics` (all three) | 3 own functions; exact on bsky/Expensify, other build on nav | its nested `react-is` copy (15 hits) | not recovered: the app's `react-is` is a hoisted module of another version, so the edge is not the signature's |
| `es-define-property`, `hasown` (Expensify) | one own function each | `get-intrinsic` / `function-bind` copies | not recovered: one hash plus one edge judged too little |
| `@react-navigation/native` (nav, bsky) | 2-6 of 48 own modules exact (nav: a workspace build of the example) | `@react-navigation/core` / `routers` copies (157 hits on nav) | fuzzy edge to `react-native` |

The rule (`promoteViaDependency`, docs/PACKAGE-SIGNATURES.md §7 "Recovery
through the module graph") confirms a path-bearing package that is not
high and was not demoted when an app module shaped like one of its own
files requires that file's dependency: exact form (all own code present
by exact hash, the required module has the dependency's exact factory) or
fuzzy form (3+ distinct mnemonic shapes, half of the own file and half of
the app module, and the required module holds 3+ hit hashes of a
confirmed dependency). Slimmed records now keep module `depIds`, the own
files that require another package (with their dependencies' module
records) and the two counts the rule reads (`slim.ownPathDistinct`,
`slim.ownFuzzy`), so the real pipeline judges as the full files do
(the tests match both). Most promotions on react-navigation-example and
bluesky name `react-native` as the dependency (`react-native-screens`,
`-gesture-handler`, `-safe-area-context`, `-worklets`,
`-is-edge-to-edge`, `@react-navigation/native`): `react-native` is required
by nearly every module, so for these the edge adds little and the
evidence is the mnemonic shape of a whole own file. All were true; a hub
dependency is the first place to look if this rule adds a false positive.
Measured on deb (`meas.sh`, offline, v4 = `db-v4-paths` over
`db-v3-clean` as the user layer; before = corpus-precision-residual):

| holdout | db-v3-clean: confirmed / TP / FP, recall | v4 before | v4 after | TPs recovered | FPs added |
|---|---|---|---|---|---|
| Expensify J3 | 128 / 89 / 39, 30.9% | 95 / 88 / 7, 92.6%, 30.6% | 98 / 91 / 7, 92.9%, 31.6% | `abort-controller`, `define-properties`, `htmlparser2` | 0 |
| react-navigation-example | 14 / 14 / 0, 18.4% | 11 / 11 / 0, 100%, 14.5% | 18 / 18 / 0, 100%, 23.7% | `abort-controller`, `@react-navigation/native`, `react-native-gesture-handler`, `-safe-area-context`, `-screens`, `-worklets`, `-is-edge-to-edge` | 0 |
| bluesky own build | 42 / 34 / 8, 17.2% | 33 / 32 / 1, 97.0%, 16.2% | 42 / 41 / 1, 97.6%, 20.7% | `abort-controller`, `@react-navigation/core`, `@react-navigation/native`, `react-native-date-picker`, `-is-edge-to-edge`, `-pager-view`, `-safe-area-context`, `-screens`, `-webview` | 0 |
| rainbow own build | 104 / 82 / 22, 15.8% | same as v3 | unchanged | none | 0 |
| metamask own build | 169 / 132 / 37, 17.6% | same as v3 | unchanged | none | 0 |

`db-v3-clean` alone is pathless, so the rule never fires there (numbers
unchanged by construction). v4 recall now exceeds v3 recall on all three
apps it covers, with v4's precision. Still lost against `db-v3-clean`:
`hoist-non-react-statics` (all three), `es-define-property` and `hasown`
(Expensify), for the reasons in the table above.

Test: `tests/gate/deps/corpus-path-recall.test.ts`.

**Shipping.** Per D17c, the DB itself is never committed — the v2 build
lives on a build host in `db-v2` (dependency-subtracted,
353-file-quarantined) and is packaged the same way round 1's first archive
was, via `tools/pkgsig/bulk/assemble.sh` pointed at a wrapper dir
(`HBC2JS_BULK_DIR=<bulk-v2-dir>`, `db` symlinked to `db-v2`) — this
never touches or replaces the v1 archives already referenced above.
`tools/pkgsig/fetch-db.sh` is unchanged (it already runs
`filter-unsubtracted.mjs` unconditionally on whatever it unpacks, so a v2
archive fetched through it is safe by construction even without the
by-hand quarantine step this task needed working directly against the
build directory). Fetch it the same way as any other remote-hosted archive:
`HBC2JS_SIGDB_SOURCE=$HBC2JS_REMOTE_HOST:<bulk-v2-dir>/dist/sigdb-<date>-partial.tar.zst
tools/pkgsig/fetch-db.sh` — once fetched into the user-cache layer, v2's
per-package supersede rule means every affected package's contaminated v1
signature (wherever it lives, including this repo's own committed starter
set) stops being read automatically.

- `tests/gate/deps/inventory.test.ts` — module-graph recovery against the
  committed `rn-template-0.72` fixture.
- `tests/gate/deps/db.test.ts` — layering precedence and the on-disk format.
- `tests/gate/deps/match.test.ts` — the offline gate check: react +
  react-native must resolve at High confidence, lodash must not; plus the
  D17d tiny-package-collision regression (`js-md5`/`@emotion/react` must not
  reach High off one coincidental module hit, but must still reach it given
  genuine multi-hit evidence) against the committed
  `tests/fixtures/sigdb/tiny-package-collision/` real signature files.
- `tests/gate/deps/ambiguous-attribution.test.ts` — G4b's regression,
  rewritten by G4c for the set-identity rule: a synthetic module whose only
  evidence is a factory exact hash shared by two distinct real packages is
  STILL attributed (blind `owners[0]` pick, `moduleOwnership` unaffected —
  the earlier `>1`-threshold refusal, commit e7c83bfa, is gone) but IS
  flagged `ambiguousOwnerHash` (G4c: 2 distinct package NAMES is already
  ambiguous, not gated on `AMBIGUOUS_OWNER_THRESHOLD`); a 20-package fixture
  is still flagged too (many claimants is a special case of "more than
  one"); and a new case proves a hash shared by several VERSIONS of the
  SAME package is NOT flagged — own(P) must still substitute it.
- `tests/gate/export/substitute-ambiguous.test.ts` — G4b's other half,
  unchanged by G4c (its assertions fabricate `ambiguousOwnerHash` directly
  on `ModuleOwnership`, independent of how match.ts computes it): a module
  flagged `ambiguousOwnerHash` is excluded from `own(P)`
  (`src/export/substitute.ts`) without sinking the rest of its package's
  substitution, and the exclusion is a real, named `unresolved` row (kind
  `ambiguous-owner`), never silently dropped.
- `tests/gate/deps/guess.test.ts` — evidence-scoring unit tests, including
  the `Object.prototype`-pollution regression test and the versioned/bare
  `package-name-string` clue plus `isHintEligibleEvidence` (`hint` tier).
- `tests/gate/deps/apk.test.ts` — APK-hint mapping unit tests.
- `tests/gate/deps/precision.test.ts` — the guess-aggregation precision
  rules, plus the `hint`-tier promotion rules (native-module/url-host alone,
  versioned vs. bare package-name-string, dependency-edge/apk/db-match never
  qualify alone, DB-negative veto and confirmed-package exclusion apply to
  hints too, and a hinted module is dropped from the printed unattributed
  list without affecting `attribution.unattributedModules`).
- `tests/gate/deps/robustness.test.ts` — `-g` build: AsyncBreakCheck elision,
  same confirmed deps/RN version as release, ≥95% of its module attribution.
- `tests/gate/deps/truth.test.ts` — D17d ground truth on the template
  (release and `-g`): confirmed-tier false positives = 0, hint-tier false
  positives = 0 (asserted, not just reported, on this fixture since it has
  no third-party dependencies at all).
- `tests/gate/deps/confirm.test.ts` — `confirmCandidates`'s pure helpers
  (dedup, baseline subtraction, RN-version-from-baseline-filename fallback,
  nearest-by-date version resolution) plus an end-to-end run against a
  stubbed `npm`/`npx` (no network): write-back + D17b layering.
- `tests/gate/cli/deps.test.ts` — the `hbc2js deps` CLI end-to-end
  (text/`--json`/`--out`/error handling).
- `tests/gate/deps/classify.test.ts` — D17h/D17j/D17i stage 2
  classification (27 tests): each signal in isolation (recurrence
  at/above/below threshold, minInstr floor, majority-of-weight fraction
  gate, node_modules-path + package-name extraction incl. scoped packages,
  bare package-relative path incl. its own route-path false-positive
  guard, package-name-version-string, `deriveAppVocabulary`'s
  frequency-window and shape-distinctive inclusion and generic-boilerplate
  exclusion, structural-shape + app-vocabulary preempting it, node_modules
  evidence winning over a vocabulary coincidence, the custom/unknown
  defaults), `buildCommonalityIndex`/`mergeCommonalityIndexes`'s
  distinct-bundle counting, and three integration checks against the real
  `rn-template-0.72` fixture (a self-built commonality index recovers its
  own eligible functions; a
  `tools/pkgsig/commonality-index.json` (optional, untracked) produces a well-formed report,
  skipped gracefully when absent (the normal state); a fully
  corpus-free run — `EMPTY_COMMONALITY_INDEX` — still derives a non-empty
  app vocabulary and classifies every module, D17j's own claim).
- `tests/sweep/deps/corpus.test.ts` — the seed-run corpus, skipped
  (INCONCLUSIVE) when its inputs are absent.
- `tests/sweep/deps/truth-react-navigation.test.ts` — D17d on
  react-navigation-example, skipped until its map/truth are generated.
- `tests/sweep/deps/confirm-react-navigation.test.ts` — `--confirm` against
  react-navigation-example with a real npm registry, `--no-shared-db`;
  skipped (INCONCLUSIVE) without the sweep tier or the fixture's
  `.hbc`/`deps-truth.json`. Numbers: "`--confirm` precision/recall" above.
- `tests/gate/deps/known.test.ts` — `parseKnownDeps` shape parsing (J7),
  no fixture needed.
- `tests/gate/deps/informed-confirm.test.ts` — blind vs informed on
  rn-template-0.72 (committed fixture, gate tier). `tests/sweep/deps/informed-vs-blind-react-navigation.test.ts`
  — the same, held-out app, sweep-gated + skips (INCONCLUSIVE) if the
  gitignored fixture isn't seeded locally. Numbers: "Informed confirm mode"
  above.

### Generic-word guesses (corpus-guess-generic)

The guessed tier carried common words as package names across the 22-app
corpus (`focus`, `any`, `reject`, `fallback`, `point`, `event`, `round`,
`regex`, `sections`, `fixed`): a bundle string literal equal to some npm
package name became a `package-name-string` guess (step 3b of
`src/deps/guess.ts`), and the npm-search fallback (step 5) seeded queries
from the same kind of string. A bare single-token string is a common
identifier, not package-identifying evidence. The rule is structural, with
no word list: a bare string counts as `package-name-string` evidence only
when it carries a package separator (`-`, `.`, `/`, `@`), or is one of the
curated native-module/host package names; the npm-search lead string needs
a separator too. `name@version` literals and native-module/url-host evidence
are unaffected. Cost: a real single-word package seen only as a bare string
(`debounce`, `invariant`, `nanoid`) is no longer guessed by that clue; it
can still be confirmed by signature, or guessed by native-module, host or
dependency-edge evidence. Measured offline against `db-v3-clean`:
Expensify guessed tier 14 reported / 3 TP / 11 FP became 8 / 2 TP / 6 FP
(`debounce` lost; `test-renderer` and `@react-native-community/checkbox`
newly surfaced as FP); react-navigation-example 5 / 4 TP / 1 FP became
4 / 4 TP / 0 FP. Tests: `tests/gate/deps/guess.test.ts` (`corpus-guess-generic`).

### Confirm on truth apps (measured 2026-11-09)

`--confirm` on Expensify, react-navigation, bluesky and rainbow (db-v3-clean and
db-v4-paths) adds 0-4 true positives per app and one false positive in total
(`semver-truncate`, a 1-module package with 0 of 1 modules exactly matched, rainbow
v4); Expensify moves 30.9% to 31.9% recall on v3-clean. Most missing truth
packages are never candidates, and 44-77% of attempted candidates do not
build under Metro. Counts and per-app rows are in `docs/METRICS.md` ("Confirm on
truth apps").

### Candidate dependency expansion is indexed (corpus-remeasure2-brex-oom)

`deriveCandidatePackages` builds one `DependencyIndex` per run: each signature directory is listed once, each signature file is read at most once, and only its dependency names are kept (never the parsed file). Previously every evidenced package re-listed the whole directory and re-parsed all its versions, which on a bundle evidencing thousands of `@aws-sdk/*` packages exhausted the heap. Expansion stays one hop from directly evidenced packages; results are unchanged.

### Matching loads slim signature records (deps-slim-sigs)

`loadSignatures(layers, { slim: true })` (used by `runDeps`, `runInformedDeps` and the MCP deps resource) parses each signature file and immediately projects it with `slimSigFile` to the fields the matcher reads, then drops the parsed JSON. Kept per function: `index, instrCount, exactHash, fuzzyHash, stringSetHash, stringCount, moduleId`; per module: `factoryFunctionIndex, localModuleId, factoryExactHash, factoryFuzzyHash, factoryIsBaseline, factoryIsDependency, path`; per file: `package, version, hbcVersion, toolchainBaseline, hashScheme, modulePaths` and the presence of `subtractedDependencies` (supersession). Dropped: names, param counts, owners, dep ids, nested counts, function-set hashes, provenance, subtractedBaselines, totalFunctions. Hash strings are interned across files, so the many shared hashes of a package's versions cost one string. `matchInventory` results are deep-equal to the full-load path (`tests/gate/deps/slim-sigs-equivalence.test.ts`); slim records are match-only and must never be written back to a sigdb. The default (`slim` unset) still returns the full parsed file for confirm/rebuild callers.

### The no-signature bucket (deps-recall-nosig, 2026-11-09)

Recall on Expensify was 30.9% with 145 of 288 truth packages having no
hbc98 signature under that NAME in db-v3-clean. Per truth package@version
(probe: a one-off script over db-v3-clean filenames, the bulk build's
`log/results.jsonl` and its four job lists; react-navigation versions from
the pinned commit's `pnpm-lock.yaml`, because its truth file has `null`
for 64 of 76):

| reason (db-v3-clean, hbc98) | Expensify (288) | react-navigation (76) |
|---|---|---|
| signature at the exact version | 75 | 3 |
| other versions only (same major.minor / same major / other major) | 68 (22 / 26 / 20) | 41 (truth version unknown) |
| never queued by the bulk build (not in its popularity population) | 108 | 13 |
| built at other versions / HBC versions only, none at hbc98 | 24 | 17 |
| queued, never built | 6 | 2 |
| build failed (peer import unresolved 5, bundle 1) | 6 | 0 |
| built, subtracted to nothing (`nullthrows`) | 1 | 0 |

The open-source truth apps look the same: never queued is 80 of 198
(bluesky), 270 of 518 (rainbow), 438 of 749 (MetaMask). No missing
Expensify package was types-only, JSON-only or app-local (react-navigation's
`@react-navigation/*` are workspace packages of the checkout, but their
alpha versions are published); they are ordinary
published JS (Sentry, `@formatjs/*`, `@turf/*`, the es-shim chain,
`domutils`, expo modules). So the bucket is a population choice, not an
unfingerprintable package type.

**Build.** The 286 missing exact versions of the two holdouts (minus
`react`, `react-native`: they are the scaffold) were built with
`build-one.mjs` (path-bearing, hbc98, RN 0.87 scaffold, 4 slots) and run
through `dep-subtract.mjs` against db-v3-clean, into an overlay
(`db-overlay-recall`, 264 files, 41 MB). The overlay files must carry
`subtractedDependencies`: `loadSignatures` drops every v1 file of a
package that has a v2 file in any layer, so an unsubtracted overlay file
of a package db-v3-clean already has is silently ignored. Two builder bugs
found on the way, fixed with tests in
`tests/gate/deps/deps-recall-nosig-entry.test.ts`:
- **Entry.** Only `require(<pkg>)` was bundled, so `@babel/runtime` (no
  root entry) failed every build, and packages the app reaches by sub-path
  (`nanoid/non-secure`, `semver/functions/*`) got signatures of other files.
  `entryPlan` (`install-plan.mjs`) adds every `exports` sub-path whose file
  exists (`*` patterns expanded on disk), with root-only as the fallback
  attempt. Packages without `exports` are unchanged.
- **Slot poisoning.** Building a package the scaffold already has
  (`@react-native/assets-registry`) ended with `npm uninstall`, which removed
  the slot's own copy; every later job in that slot then failed. A
  pre-existing package is now copied aside and restored
  (`snapshotScaffoldPackage`).

Remaining build failures (23 of 286: peer dependencies under the
`--legacy-peer-deps` fallback, exports-less packages without a main) are
in docs/BUGS.md.

**Measured** (deb, offline `scoreAgainstTruth`, sha pins matched, code at
main after the corpus-precision-forks merge, overlay symlinked beside every
file of the base DB; ceiling = signature present AND candidate):

| bundle, DB | confirmed / TP / FP | recall all (direct) | signature present | ceiling | bar losses |
|---|---|---|---|---|---|
| Expensify, db-v3-clean | 131 / 89 / 42 | 30.9% (35.2%) | 143 | 125 | 36 |
| Expensify, db-v3-clean + overlay | 207 / 167 / 40 | 58.0% (80.2%) | 280 | 224 | 57 |
| Expensify, db-v4-paths-partial | 94 / 87 / 7 | 30.2% (37.4%) | 143 | 125 | 38 |
| Expensify, db-v4-paths-partial + overlay | 170 / 164 / 6 | 56.9% (82.4%) | 280 | 224 | 60 |
| react-navigation, db-v3-clean | 14 / 14 / 0 | 18.4% (21.7%) | 44 | 33 | 19 |
| react-navigation, db-v3-clean + overlay | 18 / 18 / 0 | 23.7% (25.0%) | 65 | 47 | 29 |
| react-navigation, db-v4-paths-partial | 10 / 10 / 0 | 13.2% (15.0%) | 44 | 33 | 23 |
| react-navigation, db-v4-paths-partial + overlay | 15 / 15 / 0 | 19.7% (20.0%) | 65 | 47 | 32 |

No new false positive on either DB (before the merge, `eventemitter3` was
one; the precision rules removed it). Expensify on db-v3-clean gains 78
true positives (mostly never-queued packages and packages built before only
at other versions) and loses `hoist-non-react-statics`. react-navigation
stays at 0 FP and gains `@react-navigation/core`, `/elements`,
`/bottom-tabs`, `@react-native/normalize-colors`, `semver` (db-v3-clean
also `@react-navigation/...` one fewer than before the merge: 18, not 19).
After the overlay the bottleneck moves: the Expensify ceiling is 224/288
(77.8%), with 56 signatures never proposed as candidates and 57-60 lost at
the bar; only 8 truth packages lack a signature. react-navigation's
ceiling is 47/76.

**Fork originals (orchestrator check).** The overlay includes
`source-map@0.6.1` and `whatwg-url-without-unicode@8.0.0-3`, the originals of
the Expensify false positives `source-map-js` and `whatwg-url`. Both
originals become true positives on both DBs. With the overlay,
`whatwg-url` is no longer confirmed on db-v4-paths-partial (FPs 7 -> 6:
`source-map-js`, `lodash-es`, `ky`, `ai`, `culori`, `swiper`) but stays on
db-v3-clean, whose `whatwg-url` file is pathless. `source-map-js` stays a
false positive on both, although its db-v4-paths-partial file
(`1.2.1`, hbc98) has paths. Traced (corpus-twin-sourcemap): every
`source-map-js` version has 38-40 hits, all of them among `source-map`'s
46, in six `source-map/lib/*` target modules. That is 100% of the fork's
set but 87% of the original's, so the mutual 90% twin test failed, and
46 < 2 x 40 kept `embedded` off. The one-sided twin rule above demotes it.

| holdout (DB) | before: confirmed / TP / FP, precision | after | removed |
|---|---|---|---|
| Expensify, db-v4-paths-partial + overlay | 166 / 164 / 2, 98.8% | 165 / 164 / 1, 99.4% | `source-map-js` |
| Expensify, db-v3-clean + overlay | 204 / 167 / 37, 81.9% | 201 / 167 / 34, 83.1% | `source-map-js`, `punycode.js`, `cssstyle` |

The other 18 runs (react-navigation, bluesky, rainbow, metamask on all four
DB setups; Expensify without the overlay) are unchanged; 0 TP lost and
react-navigation stays at 0 FP. On metamask `source-map-js` stays a false
positive: the overlay holds no `source-map` for it, so no original competes.

**Version tolerance is not the lever.** Matching is already by package name
across every loaded version, so other-version signatures were already
scoring: of the 68 Expensify packages with other versions only, building the
exact version recovered 9. A nearest-version rule would add nothing the
overlay did not, so it was not built.

**Caveat: the population came from the truth files.** The overlay was chosen
by reading both holdouts' truth, which J4's acceptance rules forbid for a
generalising result. The numbers above measure the coverage ceiling (what
the shared DB gives when it has these packages), not a heuristic. The
general fix is the bulk population: it was taken from a react-native
keyword search plus popularity, which skips ordinary JS dependencies of RN
apps. Next: expand the population from the dependency closure of popular RN
apps' package.json files (no holdout consulted), then re-measure all five
apps.

Reproduce (deb): `~/_hbc2js/recall/{genjobs.mjs,drive.sh,subtract.sh,measure.mjs,runmeasure.sh}`;
jobs come from the diagnosis rows; `xargs -a jobs2.tsv -d '\n' -P4 -n1 ./drive.sh`
(`HBC2JS_BULK_DIR` = a work dir holding 4 `slots/87-N` copies of
`ScaffoldRN87` and `db/_baselines` with the three hbc98 baselines), then
`subtract.sh`, then `runmeasure.sh <tag> <merged dir>`.

### Hash-index candidate proposal (corpus-recall-candidates)

**Problem.** Candidate pre-selection only proposes a package whose name is in the bundle's strings, or a recorded dependency of such a package. On five truth apps against `db-v3-clean`, 150 truth packages had a signature at the target's HBC version and were never proposed (`tools/deps/candidate-coverage-probe.mjs`-style split, per app: Expensify 18, react-navigation-example 11, bluesky 5, rainbow 71, metamask 40):

| reason never proposed | count | would be confirmed if forced (all five apps) |
|---|---|---|
| own function hashes present in the target, nothing names it | 89 | most of the rainbow/metamask gain below |
| hop two: recorded dependency of a candidate that is not itself string-evidenced (ruled out without own evidence) | 35 | a few (`is-regex`, `is-date-object`, `lodash.debounce` on Expensify) |
| few or no of its hashes in the target (version drift, tiny package) | 19 | none |
| hashes present, bare unscoped name in strings | 2 | `@notifee/react-native` |

Forcing exactly those 150 as candidates (diagnostic, truth-informed, not a mode) added confirmed TPs with no new FP: Expensify +11, react-navigation 0, bluesky +1, rainbow +37, metamask +22. That is the ceiling a better proposal can reach here.

**Choice.** `tools/deps/build-candidate-hash-index.mjs <sigdir>` writes one `candidate-hash-index__hbc<N>.tsv` per HBC version beside the signature files (`src/deps/hash-index.ts`): every own function hash (instrCount >= 8, not owned by another package, non-baseline, hash scheme 2) that exactly ONE package name owns across the whole DB, mapped to that package. `deriveCandidatePackages` scans the file once as a Buffer, keeping only lines whose hash is in the target, and proposes a package when at least 3 of its unique hashes are present AND they are at least a third of all its unique hashes. A hash-proposed package's recorded dependencies are not expanded. No index file, or one for another HBC version, changes nothing. On `db-v3-clean` (28 GB, 71,222 files) the hbc96/hbc98 files are 8.9 / 15.3 MB, built in 2 min 15 s at 344 MB RSS.

**Rejected: proposal on hit count alone.** Two or more hashes owned by at most two packages proposed 106 extra packages on Expensify and the match stage confirmed most of them: Expensify 131 -> 175 confirmed with 42 -> 83 FP, react-navigation 0 -> 3 FP, plus TPs lost to new hash-ownership ambiguity. Those FPs are signatures that still carry someone else's code (an unsubtracted dependency, an inlined helper library: `jwk-to-pem`, `json-schema-compare`, `react-intl`); they hit on that copy, a small share of their own unique code, while a package that is really present hits on most of it. The coverage floor of one third was read off the distribution on these same five apps (confirmed FPs at coverage <= 0.31 apart from `digest-fetch` 0.66 and `react-base16-styling` 0.45), so it is tuned on the measuring stick; react-navigation-example is not an independent check of it.

**Measured** (main 87ec7b8 before, this branch after, offline; `db-v3-clean` and `db-v4-paths-partial` each with their own index; commands: `tools/deps/build-candidate-hash-index.mjs <db> --hbc 96,98`, then `scoreAgainstTruth` per app): Expensify 128 -> 130 confirmed on `db-v3-clean` and 90 -> 92 on the partial DB (+`js-base64`, `react-native-uuid`, no FP added); react-navigation-example unchanged at 0 FP; bluesky unchanged; rainbow 104 -> 127 (+22 TP, +1 FP `digest-fetch`, recall 15.8% -> 20.1%, direct 20.4% -> 26.5%); metamask 169 -> 178 (+10 TP, `bs58` lost, `react-base16-styling` in and `eventid` out as FP, recall 17.6% -> 18.8%). Both DBs give the same deltas. Of the forced ceiling (+71 TP), 34 are recovered; the rest are hop-two packages (ruled out without own evidence), packages with under 3 unique hashes, and packages under the coverage floor (`asn1.js` 0.22, `bignumber.js` 0.23, `react-redux` 0.09, `styled-components` 0.13, `react-devtools-core` 0.17, `@notifee/react-native` 0.27). Tests: `tests/gate/deps/corpus-recall-candidates.test.ts`. Remaining gaps are rows in `docs/BUGS.md`.

Corpus scale: `com.brex.mobile` (hbc98, `hbc2js deps --offline`, default heap) completes before and after with the same peak RSS (3.38 GB vs 3.37 GB) and 324 -> 328 confirmed (no truth file). Wall time went 10 min 13 s -> 21 min 39 s, but the two runs shared deb with other workers at load average 45 and 70 respectively, so that ratio is not a measurement of this change; the index scan itself reads one 15 MB file. Re-time on an idle host.

### Hop-two candidate expansion (corpus-recall-hop-two)

**Problem.** 35 truth packages (Expensify 7, react-navigation-example 5, bluesky 2, rainbow 11, metamask 10 on `db-v3-clean`) were never proposed because they are only a recorded dependency of a candidate that is itself not string-evidenced (dependency-, hash- or scope-proposed). The 2026-09-29 owner ruling: second-hop expansion only with the package's own string evidence, never on the dependency edge alone.

**Choice: "own string evidence" = an own distinctive string set.** Signature files carry no string literals, only each function's string-set hash (the hash of the set of string constants it uses) and the count. Name, `name@version` and require-path evidence are already covered by the direct substring rule, so none of the 35 had any. A hop-two package Q (a recorded dependency of a non-direct candidate, not already a candidate) is admitted when at least one target function's string-set hash equals one of Q's own functions' string sets, where that set (a) has at least 2 strings, (b) comes from a function Q's file owns (`owner` null or Q), and (c) appears in no other package's signature at that HBC version, toolchain baselines included. `tools/deps/build-candidate-hash-index.mjs` now writes `candidate-stringset-index__hbc<N>.tsv` (set hash -> its single owner) beside the hash index (`src/deps/hash-index.ts`; 4.5-4.9 MB per version on `db-v3-clean`, 2 min 41 s build, 0.21 GB RSS). `deriveCandidatePackages` reads it only for the hop-two set. A DB without that file proposes nothing at hop two. Admitted packages' dependencies are not expanded (no hop three). Tests: `tests/gate/deps/corpus-recall-hop-two.test.ts`, including the negatives: absent, shared, one-string and borrowed (another package's `owner`) sets.

**Rejected: string sets merely not shared with the parent.** Diagnosed on all five apps first (string sets present in the target and absent from the parent's functions): dozens of FP hop-two packages pass (`safer-buffer`, `is-weakref`, `is-async-function`, `lodash-es`, `whatwg-mimetype`), because their string sets are common to many packages. Global uniqueness drops them all. It also drops the TPs `is-regex`, `is-date-object`, `lodash.debounce`, `has-property-descriptors`: every one of their hashes and string sets is also in another package's signature. They are FPs when forced on metamask/rainbow, so the guard keeps them out by design (BUGS row narrowed).

**Measured** (deps-recall-candidates code before, this branch after, offline, hash index on, same index farms; `scoreAgainstTruth` per app). `db-v3-clean`: Expensify, react-navigation-example, bluesky and rainbow unchanged. Metamask 178 -> 181 confirmed (+`bare-events`, `rfdc` TP, +1 FP `jszip`, recall 18.8% -> 19.1%). `db-v4-paths-partial`: Expensify 92 -> 95 (+`abort-controller`, `define-properties`, `htmlparser2`, 0 FP); react-navigation-example 10 -> 18 at 0 FP (recall 13.2% -> 23.7%); bluesky 29 -> 39 at 0 FP (14.6% -> 19.7%); rainbow unchanged; metamask as on the clean DB. The "before" figures on `db-v4-paths-partial` (10 / 29 / 92) are wrong as a baseline: that run used a stale code copy whose `match.ts` is the corpus-precision-residual vintage (commit 43957ae), before corpus-path-recall's `promoteViaDependency`, the scattered-anchor fixes and slimmed module edges. Hop-two does not cascade.

**No cascade (deps-hop-two-cascade).** We first read the react-navigation-example gain as admitting `react-native-pager-view` and `standard-navigation` also making `@react-navigation/native`, `react-native-screens`, `react-native-safe-area-context`, `react-native-gesture-handler` and others confirm. It traced to the stale baseline above. With the current matcher on the same farm and those two packages removed from the candidate set, the app confirms 17. Each of those packages reaches high through `promoteViaDependency`'s fuzzy form with `by: react-native` (`abort-controller` through `event-target-shim`), not through the admitted packages. Admitting them adds `react-native-pager-view` only (also `viaDependency` by `react-native`). `standard-navigation` does not reach high. So hop-two's real gain on react-navigation-example is +1 TP (17 -> 18), and the rest of 10 -> 18 is path recall. On Expensify the same A/B (current code, admitted packages removed vs kept) gives 92 -> 95: exactly the three admitted packages (`abort-controller` via `event-target-shim`, `define-properties` via `has-property-descriptors`, `htmlparser2` via `domhandler`), nothing else moves. Bluesky confirms 39 under the current code. Its 29 "before" is the stale baseline too, and the hop-two share of the gap was not split out. That is principled. A candidate added to the set changes another package's score only through shared evidence: hash ambiguity (`hashOwnerNames`), demotion by a better-explaining package, or a fuzzy-form edge where the new package is the confirmed dependency D. A package that shares no hash with the other candidates moves nothing. `tests/gate/deps/corpus-recall-hop-two.test.ts` (`deps-hop-two-cascade`) pins that invariance. Corpus scale: `com.brex.mobile` (`--offline`, default heap) completes, with the same confirmed set as before, 16 min 24 s wall and 3.56 GB peak RSS (3.37 GB before, on a deb at load 50-70).

### Foreign modules in the candidate indexes (sigdb-strip-embedded, 2026-11-09)

The candidate hash index and the hop-two string-set index attribute a
path-bearing file's copies of other packages to the package each copy's path
names (docs/PACKAGE-SIGNATURES.md §7 "Foreign modules in the DB-wide
indexes"). **Measured** (deb, offline `scoreAgainstTruth`, sha pins matched;
v4-layered farm = the 23,678 hbc96/98 db-v4-paths files the running rebuild had
logged ok, else db-v3-clean; main d19fef1 + integrate-1109h before, this
branch after, each with its own index):

| bundle | before conf / TP / FP | after | change |
|---|---|---|---|
| Expensify | 100 / 93 / 7 | 100 / 93 / 7 | none |
| react-navigation | 19 / 19 / 0 | 19 / 19 / 0 | none |
| bluesky | 42 / 41 / 1 | 42 / 41 / 1 | none |
| rainbow | 121 / 105 / 16 (prec 0.868, recall 20.3%) | 119 / 104 / 15 (0.874, 20.1%) | -`digest-fetch` FP, -`browserify-rsa` TP |
| MetaMask | 178 / 147 / 31 (0.826, 19.6%) | 176 / 146 / 30 (0.830, 19.5%) | -`react-base16-styling` FP, -`browserify-rsa` TP |

No FP added. `digest-fetch` and `react-base16-styling` were the two FPs the
hash-index proposal let in through a copy (coverage 0.66 / 0.45, "Hash-index
candidate proposal"). `browserify-rsa` lost 89 of its 188 unique hbc96 hashes:
178 functions of its signature are `bn.js/lib/bn.js`, which is bn.js's code,
and with the copy attributed it no longer reaches the proposal's coverage bar.
It is a true package proposed on another package's code, the same evidence the
own-file rule refuses at score time, so the loss is the rule working.
`db-v3-clean` (pathless): the index rebuilt with this code is byte-identical
to the old one for both versions and both kinds, so its scores are unchanged
(this code, `idx-v3` farm: Expensify 130 / 91 / 39, react-navigation 14 / 14 / 0,
bluesky 42 / 34 / 8, rainbow 127 / 104 / 23, MetaMask 181 / 143 / 38). The
first cut, which dropped foreign functions instead of attributing them, added
two FPs (`react-native-root-toast`, `enzyme-shallow-equal`: pathless files
whose copies became sole owner) and three TPs (`bignumber.js`,
`process-nextick-args`, `fast-json-stable-stringify`), and was not kept. The
wider recall question (is-regex and others) is not an index-uniqueness problem
on this farm: they already have unique hashes.

### Population widening (deps-population-widen, 2026-11-09)

The never-queued bucket above is a population choice, so this widens the
population without reading any measured app. `tools/pkgsig/bulk/population-closure.mjs`
takes the dependency closure (registry `dependencies` + `peerDependencies`,
2 hops) of every package with an hbc98 file in db-v3-clean or db-v4-paths
(2,162 names), plus (c) scoped package-name strings from the string tables
of 24 real-world corpus APKs (`population-corpus.mjs`; MetaMask, rainbow,
bluesky and the au.gov.nsw app excluded and never opened; Expensify and
react-navigation are not in the corpus). The truth-chosen
`db-overlay-recall` is not a source. Not used: an npm "dependents of
react/react-native/expo" list (the registry search API has no dependents
query); the bulk build's keyword search already covers RN libraries.
**Policy:** one version per new name, the one most parent ranges resolve to
(else `latest`), because matching is by name across versions (building the
exact version of 68 other-version-only packages recovered 9). A name is new
when it has no hbc98 file. Skipped: `@types/*`, react, react-native, and
the build toolchain (typescript, eslint*, jest*, babel presets/plugins/core,
bundlers). Ranked by distinct dependent *families* (scope, else name, so one
SDK's 80 packages are one vote) + 2 per corpus app.

**Build** (deb, 6 slots, `build-one.mjs` path-bearing hbc98, then
`dep-subtract.mjs` against db-v3-clean, into `db-overlay-pop`): 2,347
planned jobs; the run stopped at job 992 after 67 min because free disk
fell to 16 GB (outside this run's ~2.5 GB). 727 built (43 reused from
identical recall-overlay builds, by name@version), 265 failed (mostly peer
imports unresolved, the known class in docs/BUGS.md; 6 npm timeouts, 2
hermesc). 739 overlay files, 82 MB.

**Measured** (deb, offline `scoreAgainstTruth`, sha pins matched, matcher
code at deps-recall-nosig, before the hash-index candidate merge; base =
db-v3-clean alone; +pop = db-v3-clean + db-overlay-pop, not db-overlay-recall):

| bundle | DB | confirmed / TP / FP | recall all (direct) | signature present | ceiling |
|---|---|---|---|---|---|
| Expensify (hbc98) | db-v3-clean | 131 / 89 / 42 | 30.9% (35.2%) | 143 | 125 |
| Expensify | + db-overlay-pop | 158 / 113 / 45 | 39.2% (42.9%) | 216 | 172 |
| react-navigation (hbc98) | db-v3-clean | 14 / 14 / 0 | 18.4% (21.7%) | 44 | 33 |
| react-navigation | + db-overlay-pop | 17 / 16 / 1 | 21.1% (23.3%) | 59 | 43 |
| bluesky (hbc98) | db-v3-clean | 43 / 34 / 9 | 17.2% (17.2%) | 75 | 70 |
| bluesky | + db-overlay-pop | 47 / 37 / 10 | 18.7% (18.7%) | 109 | 100 |
| rainbow (hbc96) | db-v3-clean | 106 / 82 / 24 | 15.8% (20.4%) | 192 | 121 |
| rainbow | + db-overlay-pop | 108 / 84 / 24 | 16.2% (20.4%) | 192 | 126 |
| MetaMask (hbc96) | db-v3-clean | 169 / 132 / 37 | 17.6% (20.3%) | 246 | 206 |
| MetaMask | + db-overlay-pop | 175 / 138 / 37 | 18.4% (20.3%) | 246 | 213 |

No true positive lost. New false positives: `@babel/standalone` on
Expensify, react-navigation and bluesky (a browser build of Babel that
embeds copies of its helpers: an embedded-copy case the precision rules do
not demote), plus `eventemitter3`, `@gorhom/bottom-sheet`, `refa` on
Expensify (`builtins` left). The toolchain skip list was fixed before the
build and was not widened after seeing these. Expensify gains 24 TPs
(`@sentry/{browser,core,react}`, `@formatjs/intl-listformat`, `expo`,
`expo-asset`, `@react-navigation/*`, `semver`, `source-map`, ...).
The hbc96 apps get no hbc98 signatures, yet gain 2 and 6 TPs. That was not
traced: the new packages' names probably change the candidate and
subtraction context.

**Completed run** (resumed 2026-11-09 after disk was freed; 6 slots, the
jobs without results; `dep-subtract` against db-v3-clean). All 2,347
planned jobs ran: 902 built, 1,445 failed (1,408 `react-native bundle`
failures, the peer-import class; 7 npm/npx timeouts, 2 hermesc, the rest
`npm install` failures, mostly platform-specific optional binaries).
Overlay `db-overlay-pop`: 901 files, 90 MB (one built file had no
subtract output). Measured with current main (bundled-dist rule,
sigdb-strip-embedded), offline, sha pins matched; "+ index" adds the
candidate hash index (`build-candidate-hash-index.mjs`, built on a
symlink copy of each layered directory, so uniqueness is across base +
overlay):

| bundle | DB | confirmed / TP / FP | recall all (direct) | + index: confirmed / TP / FP | recall all (direct) |
|---|---|---|---|---|---|
| Expensify | db-v3-clean | 128 / 89 / 39 | 30.9% (35.2%) | 130 / 91 / 39 | 31.6% (35.2%) |
| Expensify | + pop | 153 / 116 / 37 | 40.3% (42.9%) | 155 / 118 / 37 | 41.0% (42.9%) |
| react-navigation | db-v3-clean | 14 / 14 / 0 | 18.4% (21.7%) | 14 / 14 / 0 | 18.4% (21.7%) |
| react-navigation | + pop | 17 / 17 / 0 | 22.4% (25.0%) | 17 / 17 / 0 | 22.4% (25.0%) |
| bluesky | db-v3-clean | 42 / 34 / 8 | 17.2% (17.2%) | 42 / 34 / 8 | 17.2% (17.2%) |
| bluesky | + pop | 49 / 41 / 8 | 20.7% (20.7%) | 49 / 41 / 8 | 20.7% (20.7%) |
| rainbow | db-v3-clean | 104 / 82 / 22 | 15.8% (20.4%) | 127 / 104 / 23 | 20.1% (26.5%) |
| rainbow | + pop | 107 / 84 / 23 | 16.2% (20.4%) | 130 / 106 / 24 | 20.5% (26.5%) |
| MetaMask | db-v3-clean | 169 / 132 / 37 | 17.6% (20.3%) | 178 / 141 / 37 | 18.8% (20.3%) |
| MetaMask | + pop | 176 / 138 / 38 | 18.4% (20.3%) | 184 / 146 / 38 | 19.5% (20.3%) |

TPs gained by the population: Expensify +27, react-navigation +3,
bluesky +7, rainbow +2, MetaMask +6 (+5 with the index); no TP lost. New
FPs against the base: `eventemitter3` on Expensify (`builtins`,
`source-map-js`, `cssstyle` left) and `unicode-trie` on rainbow and
MetaMask; `@babel/standalone`, `@gorhom/bottom-sheet` and `refa` no longer
appear. The population and the hash index gains are additive: the index
adds +2 on Expensify but is what moves rainbow and MetaMask.

**Coverage of truth** (truth read only here, for scoring): planned
population / built overlay, by name (exact version): Expensify 85 (41) / 73
(41) of 288; react-navigation 20 / 15 of 76; bluesky 54 / 34 of 198 (both
truth files have no usable versions); rainbow 162 (95) / 97 (57) of 518;
MetaMask 190 (108) / 119 (65) of 749. The truth-chosen recall overlay
reached 58.0% on Expensify, and this run reached 39.2%. Most of the gap is
the builds that failed (see Completed run).

Reproduce (deb, `~/_hbc2js/pop/`): `population-corpus.mjs --apk-dir
../hbc2js-local-corpus/apks --exclude au.gov.nsw --exclude io.metamask
--exclude me.rainbow --exclude xyz.blueskyweb --out corpus-names.json`;
`population-closure.mjs --seed-db ../db-v3-clean --seed-db ../db-v4-paths
--hbc 98 --hops 2 --cap 3000 --corpus-names corpus-names.json --cache
registry-cache.json --out jobs-all.tsv --plan-out plan.json`; `xargs -a
jobs-all.tsv -d '\n' -P6 -n1 ./drive.sh` (stops itself below 16 GB);
`after.sh` (subtract, merge, `measure5.sh pop <dir>`). Next: finish the
remaining 1,355 jobs once disk allows, and look into why `@babel/standalone`
is not demoted.

### Bar losses: tiny packages (corpus-recall-bar, 2026-11-09)

With the overlay, 57-60 Expensify truth packages had a signature, were
candidates and still ended below "high". `tools/deps/recall-bar-probe.mjs`
(`R=<repo> node recall-bar-probe.mjs <hbc> <truth> <db> <label>`, deb)
records, per non-high candidate, the best-scoring version's tier, the gate
that stopped it, hit counts, coverage, ambiguity-dropped hits, paths and
dependency edges. Stopping reason → truth packages / non-truth candidates
(a non-truth candidate is the FP the gate would add if relaxed):

| stopped by | Exp v3-clean | Exp v4-partial | Exp v3 + overlay | Exp v4p + overlay | rnav v3 + overlay | rnav v4p + overlay |
|---|---|---|---|---|---|---|
| tiny package (<3 modules), under 5 exact functions / 150 instr | 18 / 37 | 25 / 40 | 28 / 37 | 33 / 40 | 8 / 8 | 9 / 9 |
| one module-exact hit (medium) | 6 / 17 | 2 / 20 | 14 / 17 | 10 / 20 | 9 / 1 | 8 / 1 |
| exact function hits, no module hit | 3 / 46 | 2 / 58 | 4 / 47 | 5 / 59 | 8 / 19 | 10 / 16 |
| 2 module hits, coverage path fails (5% modules / 10% functions) | 2 / 3 | 2 / 3 | 0 / 3 | 0 / 3 | 0 / 0 | 1 / 0 |
| demotion rule (few-distinct, container, scattered, embedded, twin) | 0 / 7 | 0 / 11 | 1 / 10 | 2 / 13 | 1 / 0 | 0 / 0 |
| fuzzy hits only (incl. tiny) | 6 / 78 | 6 / 83 | 6 / 80 | 6 / 85 | 2 / 78 | 3 / 75 |
| no hit | 1 / 78 | 1 / 87 | 4 / 81 | 4 / 90 | 1 / 97 | 1 / 102 |

Ambiguity (the 20-owner cutoff) is not a lever: it removes hits from 1-2
truth packages per run and 2-7 non-truth ones. The demotion rules cost
0-2 truth packages per run (`es-errors`, few-distinct: its module hits are empty
factories; `abort-controller`, twin of `event-target-shim` on pathless
files). One module hit does not separate (Expensify: `psl` 10 of 20
functions, `jose` 107, a false positive, against true packages at 2-46%).

The tiny-package row separates. A true tiny package is one or two
modules, and its copy in the app is that module: the factory matches and
most of its few functions do (`base64-js` 4 of 5, `object-assign` 3 of
4, `memoize-one` 4 of 6), but there are fewer than 5 of them, or they total
under 150 instructions. A false one with a factory hit matches a quarter
of its functions or less (`abbrev`, `wrappy` 1 of 4, `meros` 5 of 24,
`p-map`, `idb`); a false one with half its functions matched has no
factory hit (`immediate` 7 of 9). So a tiny package is now also high when
an own module factory of at least `minInstr` instructions (an empty
re-export factory does not count) exact-matches and at least half its
eligible functions do (`TINY_PACKAGE_MIN_EXACT_COVERAGE`, 0.5). The
probe found 26 truth packages and no non-truth one that pass it on
Expensify v4-partial + overlay. The path also needs `few-distinct`'s minimum
(3 distinct hashes, or all of a smaller package's), so packages whose
evidence is 1-2 hashes (`boolbase`, `nullthrows`, `call-bound`,
`fast-deep-equal`) stay plain medium rather than demoted. The first
version let them reach "high" and be demoted, and the path-recall edge
rule (corpus-path-recall) skips demoted packages, so it lost
`call-bound`, `es-shim-unscopables` and `define-properties` on Expensify;
a test now holds that order. The path-recall small-file case
(`hoist-non-react-statics`, 3 of 4 functions with the factory) is now
high through this path, with or without its edge. Rejected: path-bearing
signature as evidence (the one-module true packages are mostly
path-bearing and the false ones pathless, but only because the overlay
was built path-bearing from the truth files), and a dependency edge to a
confirmed package (most true tiny packages have one, but so does
`minimist`, and it would not lift the one-module row, where
`react-shallow-renderer` has one too).

Measured on deb (`meas2.mjs` offline `scoreAgainstTruth`, sha pins
matched; before = main 8c3cc77 and again 1812137 (identical numbers),
after = this branch merged with each;
confirmed / TP / FP, recall):

| app | DB | before | after | TPs gained |
|---|---|---|---|---|
| Expensify J3 | db-v3-clean | 128 / 89 / 39, 30.9% | 133 / 94 / 39, 32.6% | `base-64`, `base64-js`, `memoize-one`, `object-assign`, `react-fast-compare` |
| Expensify J3 | db-v4-paths-partial | 93 / 90 / 3, 31.2% | 99 / 96 / 3, 33.3% | the same + `hoist-non-react-statics` |
| Expensify J3 | db-v3-clean + overlay | 209 / 175 / 34, 60.8% | 219 / 185 / 34, 64.2% | the same + `functions-have-names`, `stacktrace-parser`, `use-latest-callback`, `utf8` |
| Expensify J3 | db-v4-paths-partial + overlay | 176 / 175 / 1, 60.8% | 186 / 185 / 1, 64.2% | as the row above |
| react-navigation | db-v3-clean | 14 / 14 / 0, 18.4% | 16 / 16 / 0, 21.1% | `base64-js`, `memoize-one` |
| react-navigation | db-v4-paths-partial | 17 / 17 / 0, 22.4% | 19 / 19 / 0, 25.0% | as above |
| react-navigation | db-v3-clean + overlay | 24 / 24 / 0, 31.6% | 27 / 27 / 0, 35.5% | + `stacktrace-parser` |
| react-navigation | db-v4-paths-partial + overlay | 23 / 23 / 0, 30.3% | 26 / 26 / 0, 34.2% | as above |
| bluesky | db-v3-clean | 42 / 34 / 8, 17.2% | 45 / 37 / 8, 18.7% | `base64-js`, `memoize-one`, `shallow-equal` |
| bluesky | db-v4-paths-partial | 39 / 39 / 0, 19.7% | 43 / 43 / 0, 21.7% | the same + `hoist-non-react-statics` |
| bluesky | db-v3-clean + overlay | 54 / 47 / 7, 23.7% | 59 / 52 / 7, 26.3% | `base64-js`, `memoize-one`, `shallow-equal`, `stacktrace-parser`, `use-latest-callback` |
| bluesky | db-v4-paths-partial + overlay | 47 / 47 / 0, 23.7% | 53 / 53 / 0, 26.8% | the same + `hoist-non-react-statics` |
| rainbow | all four | 104 / 82 / 22, 15.8% | 106 / 84 / 22, 16.2% | `ieee754`, `minimalistic-crypto-utils` |
| metamask | db-v3-clean, v4-partial | 169 / 132 / 37, 17.6% | 173 / 136 / 37, 18.2% | `ieee754`, `minimalistic-crypto-utils`, `querystringify`, `redux-thunk` |
| metamask | + overlay | 172 / 135 / 37, 18.0% | 176 / 139 / 37, 18.6% | as above |

No false positive added and no true positive lost anywhere;
react-navigation stays at 0 FP. The overlay rows use a truth-chosen
population (see "The no-signature bucket"); the rows without it are the
honest numbers. The stopping-reason table above was measured at main
87ec7b8, before the path-recall and hash-index merges. Test:
`tests/gate/deps/corpus-recall-bar.test.ts`.

### Rainbow and metamask on the full path-bearing DB (corpus-precision-rainbow-mm, 2026-11-09)

Measured offline on deb (`deps-rm/run.sh`, `meas2.mjs`: `scoreAgainstTruth`, no truth overlay), each DB a symlink farm with its own hash/string-set indexes (`build-candidate-hash-index.mjs --hbc 96,98`): `db-v3-clean`, and "full v4" = every `db-v3-clean` file replaced by its `db-v4-paths` rebuild where one exists (55,046 of 71,222 files).

| app | db-v3-clean: confirmed / TP / FP, precision, recall | full v4 before | full v4 after |
|---|---|---|---|
| Expensify J3 | 135 / 96 / 39, 71.1%, 33.3% | 107 / 100 / 7, 93.5%, 34.7% | unchanged |
| react-navigation-example | 16 / 16 / 0, 100%, 21.1% | 21 / 21 / 0, 100%, 27.6% | unchanged |
| bluesky own build | 45 / 37 / 8, 82.2%, 18.7% | 46 / 45 / 1, 97.8%, 22.7% | unchanged |
| rainbow own build | 129 / 106 / 23, 82.2%, 20.5% | 117 / 108 / 9, 92.3%, 20.8% | 115 / 108 / 7, 93.9%, 20.8% |
| metamask own build | 186 / 148 / 38, 79.6%, 19.8% | 176 / 156 / 20, 88.6%, 20.8% | unchanged |

The full DB alone removes 14 rainbow and 18 metamask FPs. The rest, traced
by where each FP's hit hashes sit in the app (source map owner) and which
rule should have caught it:

| mechanism | rainbow | metamask | status |
|---|---|---|---|
| pathless signature holding its dependencies' code; the matched version is pathless because its v4 rebuild failed (listed in `db-v4-paths.failed.txt`) | `d3-geo` (hits in `d3-array`), `jszip` (`pako`), `typeorm`, `wagmi` (`viem`, `@tanstack/*`, `@noble/curves`) | `fast-json-patch`, `is-array-buffer`, `is-regex` (es-shim chain), `jszip`, `mammoth` (`@xmldom/xmldom`), `p-map`, `reactotron-react-native`, `rpc-websockets` (`@babel/runtime`), `typeorm`, `wagmi` | open: needs those builds fixed, not a rule |
| fork or rename whose counterpart has no matching signature | `react-query` (`@tanstack/react-query`), `whatwg-url` (`whatwg-url-without-unicode`) | `react-query`, `source-map-js` (`source-map`), `superstruct` (`@metamask/superstruct`), `whatwg-url` | open (the known fork row above) |
| small package inlined in another package's pre-built dist module | `async-lock` (`@rudderstack/rudder-sdk-react-native`), `preact` (`@sentry-internal/feedback`) | `resq` (inlines `fuse.js`) | fixed for the first two (below) |
| module-graph promotion through the `react-native` hub, fuzzy edge | none | `@react-native-community/cookies`, `react-native-webview` | a fork, not the hub: the app ships `@react-native-cookies/cookies` and `@metamask/react-native-webview`, which hold the upstream code (deps-hub-edge, below) |
| code moved between packages across versions | none | `fast-xml-builder` (in the app's `fast-xml-parser`) | open |
| large file inlined in a renderer of about its size | none | `react-reconciler` (in `react-native`'s renderer) | open |
| app-vendored copy (the code really is there, under app paths) | `d3-interpolate-path` | none | not a matcher error |
| generic shapes spread over many packages | none | `@shopify/react-native-skia` | open |

**The two hub-edge FPs are forks (deps-hub-edge, 2026-11-09).** Every
`viaDependency` promotion on the five truth apps was dumped (full v4: 51
promotions; `db-v3-clean` has none, since the rule needs path-bearing files):
package, `by`, edge form, the matching own-file/app-module pairs with their
fuzzy overlap, own-file size, the app module's requires and requirers, and
which confirmed package explains each one. Metamask's two FPs are not wrong
evidence. The source map puts the matched modules under
`node_modules/@react-native-cookies/cookies/index.js` and
`node_modules/@metamask/react-native-webview/src/{WebView.android,WebViewShared}.tsx`.
Those are renames of the upstream packages, and the truth names the fork. The
cookies module still holds the string
`@react-native-community/cookies: Import libraries to android ...`, and the
webview `WebViewShared` module has the same strings as rainbow's true
`react-native-webview` 13.6.3. So nothing in the code separates them from
the TPs, and none of the measured features has a margin. Fuzzy coverage of
the own file is 0.60-0.67 for the FPs and 0.50-1.0 for the TPs
(`react-native-permissions` 0.60, `@react-navigation/native` on metamask
0.50). The FPs have 4, 7 and 12 distinct fuzzy hashes; the TPs go down to 3
(`react-native-is-edge-to-edge`, `-worklets`). Own files are 89-339
instructions; the TPs go down to 39. Neither FP's app module requires code
of a confirmed package that the own file does not declare. Requirers are
unexplained app modules for both FPs and TPs. Native-module strings are in
both. Any cut on these loses TPs and keeps a fork reported under the
upstream name it really carries, so no rule ships. They join the fork row
above. The one promotion the dump shows riding on the wrong module *is*
through the hub, but it is a TP: metamask's `react-native-permissions` index
matches `react-native-reanimated`'s index (a generic re-export shape), and 12
of the 13 explained requires of that module are reanimated, skia or
worklets code, none of which permissions declares. A guard "reject a fuzzy
pair whose app module has 3+ explained requires, most of them to confirmed
packages the own file does not declare" rejects only that pair on all five
apps. As measured that is one TP lost and no FP removed. It was not
shipped: it is correct, but only worth adding together with a case where it
removes an FP.

A rule demoting a pathless package whose path-bearing sibling versions hit
none of their own files was simulated and rejected: it would remove 7 FPs
but also 8 TPs (`react` 19.0.3 against 19.0.8's own files, `luxon`, `jsbi`,
`events`, `typedarray`, ...), whose sibling builds come from another entry
point or drifted.

**The fix.** `container` (target modules more than `CONTAINER_SIZE_RATIO`
times the whole package) sized the package by the largest of
`totalFunctions`, `rawFunctionCount` and its eligible count. On a
path-bearing signature `rawFunctionCount` also counts the builder bundle's
toolchain and runtime modules (98 for `async-lock`'s 21 functions, 123 for
`preact`'s 46), so the bound was out of reach. Path-bearing signatures now
leave the raw count out; pathless ones keep it (their toolchain functions
are not told apart). `db-v3-clean` is pathless, so its numbers are
unchanged by construction. TPs lost: 0 on all five apps.

Test: `tests/gate/deps/corpus-precision-rainbow-mm.test.ts`.

### DB growth must not cost true positives (corpus-db-growth, 2026-11-09)

Adding the population-retry overlay (`db-overlay-pop2`, 1,251 path-bearing files, branch deps-population-widen-3) to db-v3-clean + `db-overlay-pop` lost true packages and added false ones. Traced per package (deb, `scoreAgainstTruth` plus a per-package probe of candidacy, tier, demotion and each hit hash's claimants) to four mechanisms:

| mechanism | TPs lost (+pop2 vs +pop, main) | FPs added |
|---|---|---|
| Copies claimed as own: a path-bearing dist file that inlines other packages (`@vitest/pretty-format` holds react-is and pretty-format, `esquery.min.js` holds estraverse), or a pathless file that carries a copy (`buffer-crc32`, `smart-buffer`: buffer's code), counts the copy as its own. It demotes the real package (`embedded`/`twin`) and confirms on the copy. The extra candidates pop2 adds bring more carriers in. | react-is (Expensify) | buffer-crc32, smart-buffer, @vitest/pretty-format (Expensify), esquery (bluesky) |
| Ambiguity cutoff growing with the candidate set: `AMBIGUOUS_OWNER_THRESHOLD` (20) counts claimants among the loaded candidates. pop2 grew MetaMask's candidates 816 -> 1,253, and the ljharb hashes went from under 20 pathless claimants to 20-21. None of these claimants is path-bearing, so the paths cannot tell copies from owners. | define-properties, es-define-property, has-symbols, hasown (MetaMask); color, react-native-gesture-handler (bluesky: 2.14.0's 23 module hits sit on factories that about 20 files share) | safe-array-concat, is-string (MetaMask, rainbow) |
| Proposal uniqueness eroded: js-base64's few unique hashes are small base64 helpers that pop2's large own-path bundles also contain (pdfjs inside officeparser, typescript/lib, terser), so the hash index no longer proposes it | js-base64 (Expensify) | none |
| Truth gap, not a scoring error: `@sentry/{replay,replay-canvas,browser-utils,feedback}` 10.71.0 hit 0.35-0.91 of their own code. Other path-bearing files attribute that code to those same packages, and @sentry/browser 10, a TP, depends on them. Expensify's truth file lists only browser/core/react/react-native. | none | the four @sentry/* (Expensify), @octokit/oauth-methods |

**Fix (first mechanism).** `matchInventory` collects, from every loaded path-bearing file's foreign modules, which packages a target hash is attributed to. It keeps an attributed package only if its own loaded signature also holds the hash as own code. For any other claimant, that hash is a copy. It is not a hit, not in the denominators and adds no owner to `hashOwnerNames`, the same as the own-file rule for foreign modules (`OwnView` in `src/deps/match.ts`). Slim signatures now keep foreign functions that hold a target hash, together with their module, so slim scoring sees the same attribution. The first cut took attributions to packages with no loaded claimant (a fork's path, a dist that inlined the code). On Expensify + pop it lost hasown, es-define-property and define-properties, and on bluesky color, react-native-svg and react-native-gesture-handler. Requiring a loaded claimant fixed that. Tests: `tests/gate/deps/corpus-db-growth.test.ts` (synthetic: the carrier demotes the real packages only when no path evidence exists, an own path-bearing file keeps its code, and an unclaimed attribution takes nothing).

**Measured** (deb, offline `scoreAgainstTruth`, sha pins matched; main 6e6a2ff vs this branch; each layered dir with its own candidate index; confirmed / TP / FP):

| bundle | base main | base fix | +pop main | +pop fix | +pop+pop2 main | +pop+pop2 fix |
|---|---|---|---|---|---|---|
| Expensify | 135 / 96 / 39 | same | 163 / 126 / 37 | 160 / 126 / 34 | 169 / 125 / 44 | 155 / 126 / 29 |
| react-navigation | 16 / 16 / 0 | same | 19 / 19 / 0 | same | 19 / 19 / 0 | same |
| bluesky | 45 / 37 / 8 | same | 53 / 45 / 8 | same | 51 / 44 / 7 | 48 / 42 / 6 |
| rainbow | 129 / 106 / 23 | same | 133 / 108 / 25 | same | 135 / 109 / 26 | same |
| MetaMask | 186 / 148 / 38 | same | 192 / 153 / 39 | same | 188 / 149 / 39 | same |

The pathless base DB scores exactly as before. On Expensify, +pop loses sax, encoding, typeorm and octokit as FPs and gains source-map-js as one. +pop2 restores react-is and drops 16 FPs, mostly buffer carriers. Expensify +pop2 now matches +pop on TPs (126) with fewer FPs (29 vs 34). Not yet met: bluesky +pop2 loses lodash.debounce and react-native-svg against main (+FP web-streams-polyfill), not traced. The ambiguity-cutoff mechanism (MetaMask's four ljharb TPs, bluesky's color and react-native-gesture-handler) is untouched. Every claimant there is a pathless file, so it needs a claimant-independent rule. Candidates for that rule: count only claimants whose recorded dependency closure does not contain another claimant, or a DB-wide rather than candidate-relative count. js-base64's proposal loss is also still open.

### Embedded packages (deps-react-shims-1214, 2026-12-14)

The starter DB's `react-native@<ver>` files are whole Metro bundles of `require("react-native")` with no module paths, so they hold a copy of everything RN pulls in. On rn-template-0.72 that made react's index, production build and jsx-runtime (152/153/192/193) react-native's, `own(react)` empty, and the export's S2 count two extra react-native boundary modules. **Rule** (`src/deps/embedded-owner.ts`, applied at the end of `matchInventory`): package P EMBEDS package Q when Q's signature is smaller and at least half of its function hashes are also in P's. A module P owns moves to Q on (E1) Q holding at least 3, and at least a fifth, of its sizeable functions; (E2) being a one-dependency shim whose factory hash Q claims, re-exporting a Q module; (E3) requiring only Q modules, being imported only through Q-claimed shims, at least one of which something other than P imports. The last clause keeps use-sync-external-store's shim (414/415, requires only react, reached only from RN code) with RN; without it both moved to react. `owners` is reordered, never filtered, and `embeddedIn` names P. A module with no Q evidence never moves: @babel/runtime helpers (3, ...) stay react-native's until the DB has an @babel/runtime signature or path-bearing react-native files. Rejected: prefer the smallest claimant of a shared hash; the shim hash is identical for RN's AssetRegistry re-export (429), so only the shim's target can decide. **Measured** (`scoreAgainstTruth`, rn-template truth, release / -g): per-module accuracy 77.3% -> 78.2% / 75.2% -> 76.2%, wrong 39 -> 35 both, by weight 81.6% -> 82.5% / 81.3% -> 82.2%; exactly 152/153/192/193 move. Tests: `tests/gate/deps/embedded-owner.test.ts`.

### Ambiguity counts independent owners (corpus-ambiguity-cutoff, 2026-11-10)

`AMBIGUOUS_OWNER_THRESHOLD` (20) counted claimant names among the loaded candidates, so loading more candidates alone pushed true packages' hashes over it. Traced on deb: MetaMask's ljharb hashes (es-define-property, hasown, has-symbols: get-intrinsic code that J4 left in every pathless dependent because only direct dependencies are subtracted) went from under 20 to 20-21 claimants with pop2. Bluesky's react-native-gesture-handler lost 23 module hits on 5-10 instruction factories that 30-46 unrelated packages share (art, asynckit, core-js, ms, debug). Under +pop those factories had 10-19 claimants, so its tier rested on how few candidates were loaded. **Rule** (`independentOwnerRule` in `src/deps/match.ts`): below the threshold nothing changes. At or above it, a claimant whose transitive recorded dependency closure (loaded files' `subtractedDependencies`) holds another claimant is not an owner: it carries that claimant's code. An owner keeps the hash while fewer than 20 owners remain. An owner that the target supports also keeps it while fewer than 20 supported owners remain. A package is supported when it has at least one target hash, of at least `minInstr` instructions, that no other loaded package claims. Candidates with no evidence of their own are not competing owners. Loading more dependents or more unsupported candidates therefore changes nothing. A non-owner never gains a hash, so dependents and unsupported carriers cannot become new false positives. Code shared by 20 or more independent, unsupported claimants stays ambiguous (the boilerplate family). Rejected: a DB-wide claimant count. It grows with the DB itself and is already above 20 for get-intrinsic code. Tests: `tests/gate/deps/corpus-ambiguity-cutoff.test.ts`. A supported package's unique hit must be at least `minInstr` instructions, not generic in the target (`TARGET_GENERIC_COPIES`), and held by no loaded package of another name (review-1110). Measured below with the copies-rule change; the closure rule alone (v1) was dropped because it left bluesky's react-native-gesture-handler and react-native-svg lost.

**Copies rule over-reach (corpus-db-growth open item 2).** Traced on deb, the proposed direction test (the attributed package contains the claimant's whole own code) never holds on the real cases, and a minInstr floor would not help: lodash.debounce and lodash.throttle are both in bluesky, each holds a function the other lacks, and the target holds every shared helper twice. react-native-svg's lost code is its pegjs-generated transform parser (factory, 130/148-instruction runtime helpers), which xcode's pbxproj parser also holds; @expo/config's paths name it `xcode/...`, and xcode is not in the app (about 7 of its 159 eligible functions in the target). **Rule** (`viewOf` and the `attributed` filter in `src/deps/match.ts`): (1) a path attribution takes a hash from other claimants only for an attributed package the target holds, at least `DEFAULT_MIN_COVERAGE` of one of its loaded files' own eligible code; a path says where a copy sits, not where the target's copy came from, and without the attribution scoring is as before corpus-db-growth. (2) A claimant keeps an attributed hash the target holds more often than there are attributed packages, when its own module holding the function is in the target (factory exact hash present); a dist carrier the app does not ship (@vitest/pretty-format beside Expensify's two react-is copies) stays a copy. Tests: the two "corpus-db-growth:" tests on doubly held hashes and absent attributed packages.

**Measured** (deb, offline `scoreAgainstTruth`, merged with deps-combined-1110 at 0482612; confirmed / TP / FP; "off" is the old candidate-relative count, same copies rule):

| bundle | base off | base new | +pop off | +pop new | +pop+pop2 off | +pop+pop2 new |
|---|---|---|---|---|---|---|
| Expensify | 135 / 98 / 37 | same | 159 / 125 / 34 | same | 156 / 126 / 30 | same |
| react-navigation | 17 / 17 / 0 | same | 20 / 20 / 0 | same | 20 / 20 / 0 | same |
| bluesky | 46 / 38 / 8 | same | 54 / 46 / 8 | same | 51 / 44 / 7 | 56 / 47 / 9 |
| rainbow | 130 / 107 / 23 | same | 134 / 109 / 25 | same | 136 / 110 / 26 | same |
| MetaMask | 190 / 155 / 35 | 192 / 156 / 36 | 196 / 158 / 38 | 198 / 159 / 39 | 192 / 154 / 38 | 199 / 158 / 41 |

lodash.debounce, react-native-svg and react-native-gesture-handler (bluesky) and readable-web-to-node-stream (MetaMask) are TPs on every DB. +pop2 has at least the TPs of +pop on every app except MetaMask (158 vs 159). Open: esquery (bluesky +pop2) and @vitest/pretty-format (Expensify +pop2) are FPs under both counts, so the copies change brings them back (esquery shares the pegjs runtime with svg; pretty-format's module guard did not hold on the real file); MetaMask's +3 FPs and bluesky's +2 under the new count are not yet traced.

### Landing check (deps-land-1110, 2026-11-10)

Every open FP and TP loss from the ambiguity-cutoff and combined branches was traced on deb (matcher logging plus `why.mjs`, with rules switched off one at a time). Changes:
- (1) **Owner count.** Under the new count, an unsupported owner keeps a hash that 20 or more names claim only when another claimant depends on it. MetaMask's `eventid` and `ent` held get-intrinsic-era code that 20-22 loaded packages carry. The hbc96 DB has no get-intrinsic or call-bound, so 9-15 mutually independent carriers were left and each kept the code. Removing dependents says something only about the package they depend on. es-define-property, hasown, has-symbols and ieee754 keep their hashes this way.
- (2) **Support.** A supported package now needs `MIN_DISTINCT_EVIDENCE_HASHES` distinct unique target hits. Bluesky's `realm` (one 28-instruction function) and `victory-core` (8 and 13 instructions) were supported by one or two. Every bluesky TP that relies on support has dozens. Switching the rule off changes nothing on MetaMask, so cross-fetch, immer, react-native-screens and which-typed-array lose nothing.
- (3) **Closure.** The closure rule uses the file's own version's closure: its sidecar entry, or else its own `subtractedDependencies`. The farm's sidecar lists only non-empty closures. lodash.throttle 4.0.x depends on lodash.debounce, while 4.1.1 depends on nothing and inlines debounce. The per-package union over versions set 4.1.1's inlined code aside.

Tests: the "deps-land-1110:" tests in `tests/gate/deps/corpus-ambiguity-cutoff.test.ts`.

**Rejected:** a held-module copies rule. It counted a function as a copy when other packages' modules that the target holds account for every instance. It fixed esquery and four Expensify +pop2 FPs, but lost @react-navigation/elements (react-navigation +pop/+pop2) and @sentry/feedback (bluesky +pop2). @sentry/react-native's pathless signature carries feedback's build, and a pathless file does not say which module a function is in. It also cost twin demotions on Expensify (FPs ai, builtins). Restricting it to files with no held module, or excluding dependents, did not remove those losses.

**Still open:**
- `is-date-object` (MetaMask +pop2): the same hashes and dependents as es-define-property. The source map has es-define-property, get-intrinsic and call-bound but no is-date-object or deep-equal.
- `esquery` (bluesky +pop2): pegjs runtime shared with react-native-svg's pathless file. It is also an FP on integrate-1110a.
- `call-bound` (Expensify +pop) and `abort-controller` (Expensify, farm): integrate-1110a confirmed call-bound by edge promotion from get-intrinsic on two hashes eight other packages hold, and abort-controller's five hits are all held by react-native's pathless file. The review-1110 rule (no promotion on another package's module) turns down both.
- `readable-web-to-node-stream` (MetaMask, farm): its own code is 11 of 215 hits after closure subtraction; this is the corpus-db-growth attribution loss recorded under "Combined rule hardening". It is a TP on base, +pop and +pop2.

**Measured** (deb, offline `scoreAgainstTruth`, confirmed / TP / FP, precision; integrate-1110a, which has the same `src/deps` as main, against deps-land-1110):

| bundle | DB | integrate-1110a | deps-land-1110 | TP lost / gained |
|---|---|---|---|---|
| Expensify | base | 135 / 98 / 37, 72.6% | same | - |
| Expensify | +pop | 163 / 126 / 37, 77.3% | 159 / 125 / 34, 78.6% | -call-bound |
| Expensify | +pop2 | 169 / 125 / 44, 74.0% | 156 / 126 / 30, 80.8% | +react-is |
| react-navigation | base / +pop / +pop2 | 17/17/0, 20/20/0, 20/20/0 | same | - |
| bluesky | base | 46 / 38 / 8, 82.6% | same | - |
| bluesky | +pop | 54 / 46 / 8, 85.2% | same | - |
| bluesky | +pop2 | 52 / 45 / 7, 86.5% | 54 / 47 / 7, 87.0% | +color, +react-native-gesture-handler |
| rainbow | base / +pop / +pop2 | 130/107/23, 134/109/25, 136/110/26 | same | - |
| MetaMask | base | 190 / 155 / 35, 81.6% | 191 / 156 / 35, 81.7% | +ieee754 |
| MetaMask | +pop | 196 / 158 / 38, 80.6% | 197 / 159 / 38, 80.7% | +ieee754 |
| MetaMask | +pop2 | 192 / 154 / 38, 80.21% | 197 / 158 / 39, 80.20% | +es-define-property, +has-symbols, +hasown, +ieee754 (FP +is-date-object) |

Transitive-subtraction farm (`deps-combined/run.sh`), integrate-1110a against deps-land-1110:
- react-navigation: 22/22/0 against 22/22/0.
- Expensify: 107/102/5 against 104/101/3. Lost abort-controller.
- bluesky: 47/46/1 against 47/46/1.
- rainbow: 116/109/7 against 115/109/6.
- MetaMask: 179/165/14 against 177/164/13. Lost readable-web-to-node-stream.

Precision is at least integrate-1110a's in every column but MetaMask +pop2. There it is 0.005 points lower: four TPs gained against the is-date-object FP.

### Fork relabel (corpus-fork-relabel, 2026-11-09)

**Problem.** One kind of false positive comes from an app that ships a fork or
rename Q of an upstream package P. Q's code is P's code, so P's signature
matches, but the truth (and the app's `package.json`) names Q. Known cases on
the full-v4 farm: `@react-native-community/cookies` (Q
`@react-native-cookies/cookies`), `react-native-webview`
(`@metamask/react-native-webview`), `superstruct` (`@metamask/superstruct`),
`react-query` (`@tanstack/react-query`), `whatwg-url`
(`whatwg-url-without-unicode`), `source-map-js` (`source-map`).

**Where Q's name is.** A dump of every string naming these families on
metamask, rainbow and Expensify showed that Q is usually named outside P's
matched code. The places are the app's own bundled `package.json` (metamask
lists `@metamask/react-native-webview`, `@react-native-cookies/cookies` and
`@tanstack/react-query`), a dependent's `package.json` (`react-native-url-polyfill`
lists both `whatwg-url` and `whatwg-url-without-unicode`, and `css-tree`
lists `source-map`), and error strings in other packages' code (`@metamask/utils`
names `@metamask/superstruct`). Rainbow's `react-query` has no `@tanstack`
string at all, so that case stays a false positive.

**Choice** (`src/deps/fork-relabel.ts`, run after `matchInventory` in
`runDeps`). A string "names" a package when the whole string is the name or
`name@version`. A confirmed package P is reported as Q (`ConfirmedDep.forkOf: P`,
`forkEvidence` quoting the strings, tier and version unchanged) when exactly
one Q that the bundle names fits one of these rules:
- `scoped-copy`: P is unscoped and Q is `@scope/P`.
- `own-scope`: P and Q have the same basename, and Q's scope contains it
  (`@react-native-cookies/cookies`).
- `affix`: P and Q are in the same scope, and one is the other plus
  `-word...` at either end. The shorter name must still contain a separator,
  following the corpus-guess-generic rule. Q must have no signature in the DB.
  Q must also be named in a `package.json`-shaped module: one function, no
  requires, and the strings `name`, `version` and a dependency key.

Guards: Q is not confirmed itself (if it is, the twin rules decide). `@types/*`
never counts as a fork. Every module that names P must also name Q and name at
most `FORK_CONTEXT_MAX_CONFIRMED` (4) other confirmed packages. In a small
`package.json` the upstream name is a keyword or description. An app's own
`package.json`, which lists everything, keeps P.

**Rejected.**
(1) Looking for Q only in P's matched modules: for 5 of the 6 families the
name is in a `package.json` or in another package's code, not in P's code.
(2) Requiring Q to have no signature for every rule: `@tanstack/react-query`
has 19 signature files, none of which match the app.
(3) Accepting affix names from code: React's renderer calls itself
`react-native-renderer`, which made rn-template's `react-native` look like a
fork. The guard tests in `truth.test.ts` caught it.
(4) A hand-written list of rename families.

Measured offline on deb (`deps-forks/run.sh` = `deps-rm/run.sh`, `meas2.mjs`
`scoreAgainstTruth`). Before is this branch's merge base (deps-hub-edge + main),
after is the relabel. Each cell is confirmed / TP / FP, precision:

| app | db-v3-clean before | after | full v4 before | after |
|---|---|---|---|---|
| react-navigation-example | 16 / 16 / 0, 100% | unchanged | 21 / 21 / 0, 100% | unchanged |
| bluesky | 45 / 37 / 8, 82.2% | unchanged | 46 / 45 / 1, 97.8% | unchanged |
| rainbow | 129 / 106 / 23, 82.2% | unchanged (`test-renderer` FP relabelled to `react-test-renderer`, still an FP) | 115 / 108 / 7, 93.9% | unchanged |
| metamask | 186 / 148 / 38, 79.6% | 186 / 151 / 35, 81.2% | 176 / 156 / 20, 88.6% | 176 / 162 / 14, 92.0% |
| Expensify J3 | 135 / 96 / 39, 71.1% | 135 / 98 / 37, 72.6% | 107 / 100 / 7, 93.5% | 107 / 102 / 5, 95.3% |

Converted FP to TP. On metamask v4: cookies, webview, `react-query`,
`superstruct`, `source-map-js` and `whatwg-url`. On metamask v3:
`superstruct`, `source-map-js` and `whatwg-url`. On Expensify, both DBs:
`source-map-js` and `whatwg-url`. TP lost: 0. Recall rises by the same amount.
Still open: rainbow's `react-query` (no `@tanstack` string) and rainbow's
`whatwg-url`, where some guard holds (not traced). Metamask v3's `react-query`
also stays an FP, also not traced.
Test: `tests/gate/deps/corpus-fork-relabel.test.ts`.

### Inlined dependency (corpus-mm-precision-inlined, 2026-11-09)

After the fork relabel MetaMask had 14 full-v4 false positives. Source-map
owners of their hit functions, by class: a pathless signature whose hits
are its dependencies' code (8: `is-regex`, `is-array-buffer`,
`fast-json-patch` on the es-shim helpers; `jszip` on pako, `mammoth` on
@xmldom/xmldom, `wagmi` on viem and @tanstack/query-core, `rpc-websockets`
and `reactotron-react-native` on @babel/runtime and eventemitter3); small
shared helpers (4: `p-map` on @babel/runtime helpers, `resq` on fuse.js,
`@shopify/react-native-skia` spread over vision-camera, reanimated and
others, `typeorm` mostly on app code); a copy inside another package's file
(2: `react-reconciler` in React Native's renderer modules, `fast-xml-builder`
in fast-xml-parser's dist). No truth label is wrong: none of the 14 has a
`node_modules/<pkg>/` source in the map; `reactotron-react-native` is only
named in the app's bundled `package.json`, `@shopify/react-native-skia` only
in vision-camera's optional-dependency proxy, `wagmi` only as a token
ticker. The first class, the largest, has no sound rule on this evidence.
Two were simulated on dumps of all five apps and rejected. (1) Hits all
shared with other confirmed packages, with none of the package's own
functions hit: it also removes `is-typed-array` (metamask) and `d3-array`
and `d3-color` (rainbow), which are true but at a drifted version. (2) The
package's entry module must hit: it would cost 30 true packages on
metamask. The fix takes the copy class instead. `inlined`
(`demoteExplained`, after `twin`) demotes P when a path-bearing high
package Q declares P in `subtractedDependencies` and 90% of P's hit
occurrences sit in target modules that also hold at least 3 of Q's own-file
hits that are not in P's signature. One target module is one source file,
so that file is Q's, and P is inlined in Q's dist (fast-xml-parser's
209-function bundle holding the builder that later releases split out). An
installed P has modules of its own. Without the declared edge it is
unsound. React Native does not declare `react-reconciler`, and Expensify's
real reconciler module also holds renderer-shaped functions from RN's
signature, so a variant without the edge removed a true `react-reconciler`
there. Test: `tests/gate/deps/corpus-mm-precision-inlined.test.ts`.

Measured offline on deb (`meas2.mjs` `scoreAgainstTruth`, full v4 farm
`deps-rm/f-v4`), confirmed / TP / FP, precision, recall. A: main before and
this rule alone on main. B: `deps-db-growth` (no fork relabel) and the
merge of relabel + db-growth + this rule.

| app | A: main | A: + inlined | B: db-growth | B: merged |
|---|---|---|---|---|
| metamask | 176 / 162 / 14, 92.0%, 21.6% | 175 / 162 / 13, 92.6%, 21.6% | 175 / 155 / 20, 88.6%, 20.7% | 174 / 161 / 13, 92.5%, 21.5% |
| rainbow | 115 / 108 / 7, 93.9%, 20.9% | unchanged | 114 / 108 / 6, 94.7%, 20.9% | unchanged |
| Expensify J3 | 107 / 102 / 5, 95.3%, 35.4% | unchanged | 105 / 100 / 5, 95.2%, 34.7% | 105 / 102 / 3, 97.1%, 35.4% (relabel) |
| bluesky | 46 / 45 / 1, 97.8%, 22.7% | unchanged | 44 / 43 / 1, 97.7%, 21.7% | unchanged |
| react-navigation | 21 / 21 / 0, 100%, 27.6% | unchanged | unchanged | unchanged |

The rule removes `fast-xml-builder` on metamask and nothing else. It costs
no TP on any app. In B, every other change comes from the fork relabel.

**Retry of the failed jobs** (deps-population-widen-3, 2026-11-09). The
1,445 failed jobs were re-run on deb with main's builder fixes
(`src/deps/builder-support.ts`: Node built-in shims, peer installs,
unresolved-module retry, `CI=true` watcher), per-job npm/npx timeouts
raised to 300 s, 6 slots with real scaffold copies (the first run's six
slots were symlinks to one shared scaffold), into `db-overlay-pop2`
(`dep-subtract` against db-v3-clean; `db-overlay-pop` untouched). Failure
class, before (first full run, 2,347 jobs) and after (retry of the 1,445):

| class | before | after retry |
|---|---|---|
| built (+ 43 reused) | 859 (+43) | 1,252 of 1,445 |
| bundle, not a built-in or missing import | 1,160 | 132 |
| bundle, Node built-in unresolved | 170 | 0 |
| bundle, other unresolved module | 77 | 21 |
| `npm install` | 26 | 15 |
| hermesc | 3 | 24 |
| npm/npx timeout | 7 | 1 |
| other | 2 | 0 |

Together 2,154 of 2,347 jobs have a build (92%). The 24 hermesc failures
are new: shimmed or retried bundles that hermesc rejects (one example is a
helper bundle with an invalid assignment left-hand side). Overlay
`db-overlay-pop2`: 1,251 files, 202 MB (one built file had no subtract
output).

Measured with current main, offline, each layered directory a symlink copy
with its own `build-candidate-hash-index.mjs` index; base = db-v3-clean,
+pop = base + `db-overlay-pop`, +pop2 = base + both overlays (confirmed / TP
/ FP, recall all):

| bundle | base | + pop | + pop + pop2 |
|---|---|---|---|
| Expensify | 135 / 96 / 39, 33.3% | 163 / 126 / 37, 43.8% | 169 / 125 / 44, 43.4% |
| react-navigation | 16 / 16 / 0, 21.1% | 19 / 19 / 0, 25.0% | 19 / 19 / 0, 25.0% |
| bluesky | 45 / 37 / 8, 18.7% | 53 / 45 / 8, 22.7% | 51 / 44 / 7, 22.2% |
| rainbow | 129 / 106 / 23, 20.5% | 133 / 108 / 25, 20.8% | 135 / 109 / 26, 21.0% |
| MetaMask | 186 / 148 / 38, 19.8% | 192 / 153 / 39, 20.4% | 188 / 149 / 39, 19.9% |

The retry does not help: 1,251 more packages move the five apps by -1 to +1
TP and add false positives. Expensify gains `@formatjs/intl-localematcher`
and loses `js-base64` and `react-is`; new FPs `buffer-crc32`,
`@sentry/{replay,replay-canvas,browser-utils,feedback}`, `smart-buffer`,
`@vitest/pretty-format`, `@octokit/oauth-methods` (the `@sentry/*` ones are
sub-packages whose modules overlap the SDK's own). MetaMask loses four TPs
(`define-properties`, `es-define-property`, `has-symbols`, `hasown`) and
gains `is-string`; rainbow and MetaMask gain `safe-array-concat`; bluesky
gains `@sentry/feedback` and loses `color` and `react-native-gesture-handler`
while gaining `esquery`. The lost TPs are small shim-like packages; the cause was not
traced (the larger population probably changes candidate/subtraction context). Against the base, the first
overlay's gains (Expensify +30 TP, bluesky +8, react-navigation +3) are
unchanged and it still loses no TP. This mixes in no truth overlay
(`db-overlay-recall`). Next: trace why those TPs are lost before building more.

Reproduce (deb, `~/_hbc2js/pop2/`): jobs-retry.tsv = jobs-all.tsv minus the
`ok` results of the first run; `drive.sh` (stops below 15 GB) via `xargs -P6`;
`subtract.sh`, `after3.sh` (merge, index, `measure.sh <tag> <dir>`).

### Tiny packages on DB-unique hashes (deps-rnav-recall, 2026-11-09)

On react-navigation-example (full v4 farm, offline, no overlay) 21 of 76
truth packages are reported, all true. Each of the other 55 was put in one
bucket by where it stops (a classification script that also forces every
truth package into the candidate set and scores every DB version at HBC 98):

| cause | count | packages / note |
|---|---|---|
| (a) not in the DB | 29 | the five `@react-navigation/*` workspace packages (bottom-tabs, devtools, drawer, elements, native-stack), `react-native-tab-view`, `react-native-drawer-layout`, `expo-asset`, `expo-constants`, `expo-font`, `expo-linking`, `expo-splash-screen`, four `@expo-google-fonts/*`, three `@react-native-vector-icons/*` font packages (asset modules only), `@expo/react-native-action-sheet`, `@babel/runtime`, `@react-native/assets-registry`, `@ungap/structured-clone`, `semver`, `filter-obj`, `split-on-first`, `warn-once`, `use-latest-callback`, `react-native-showtime` |
| (a) in the DB, no HBC 98 build | 3 | `expo`, `nullthrows`, `@react-native-vector-icons/common` |
| (a) HBC 98 builds, no exact hit at any version | 1 | `nanoid` |
| (b) no eligible function | 0 | |
| (c) tiny-package bar | 12 | 4 with half their functions exact but no factory hit (`invariant`, `@react-native/normalize-colors`, `react-freeze`, `stacktrace-parser`); 4 not candidates (`decode-uri-component`, `escape-string-regexp`, `fast-deep-equal`, `expo-blur`); 4 with no exact hit (`hoist-non-react-statics`, `react-is`, `standard-navigation`, `use-sync-external-store`) |
| (c) function hits, no module hit | 8 | all an older version than the app ships: `@react-navigation/core` 6.4.17, `@react-native/virtualized-lists` 0.72.8, `@tanstack/query-core`, `@tanstack/react-query`, `expo-modules-core`, `expo-status-bar`, `promise`, `@react-native-async-storage/async-storage` |
| (c) one module hit | 1 | `@react-navigation/routers` |
| (c) demotion rule | 0 | |
| (d) not really in the bundle | 0 | the font packages above contribute asset registrations only |
| (e) not a candidate, high when forced | 1 | `query-string` |

So most of the loss is the DB (33 in (a), and the 8 function-only ones are
version gaps too). The sound part of (c) is the first group of the tiny row.
Their own functions match exactly; the factory does not, because the app's
Babel preset or export list differs from the DB build. The existing tiny
path needs that factory. These hits are different from the false tiny
packages' hits: each is a hash that the candidate hash index (`maxOwners`
1, the whole DB at that HBC version) gives to this one package. The false
ones (`immediate`, `wrappy`, `meros`, rainbow's family of 23 packages built
from one dist file) have no such hash or only one (`btoa`, `quickselect`).
So a tiny package is now high when at least half its eligible functions
exact-match and at least `TINY_PACKAGE_MIN_DB_UNIQUE_HITS` (2) of the hits
are DB-unique (`uniqueHashOwnersInTarget` in `hash-index.ts`, passed to the
matcher as `MatchOptions.uniqueHashOwners`). This path is exempt from
`few-distinct`, which exists for one repeated boilerplate shape. Hashes are
looked up only for scheme-2 files and only in layers that carry an index
for the target's HBC version. With no index the path is off.

Measured on deb (`meas2.mjs` offline `scoreAgainstTruth`, full v4 farm,
sha pins matched; before = main 81cde59; confirmed / TP / FP, precision,
recall):

| app | before | after | TPs gained |
|---|---|---|---|
| Expensify J3 | 107 / 100 / 7, 93.5%, 34.7% | unchanged | none |
| react-navigation-example | 21 / 21 / 0, 100%, 27.6% | 22 / 22 / 0, 100%, 28.9% | `@react-native/normalize-colors` |
| bluesky own build | 46 / 45 / 1, 97.8%, 22.7% | 47 / 46 / 1, 97.9%, 23.2% | `@react-native/normalize-colors` |
| rainbow own build | 115 / 108 / 7, 93.9%, 20.8% | 116 / 109 / 7, 94.0%, 21.0% | `base-64` |
| metamask own build | 176 / 156 / 20, 88.6%, 20.8% | 179 / 159 / 20, 88.8%, 21.2% | `base-64`, `klona`, `valid-url` |

No false positive was added and no true positive was lost. On
react-navigation, `invariant`, `react-freeze` and `stacktrace-parser`
qualify in the classification run but are still not reported by the
pipeline. That is an open item. Test: `tests/gate/deps/deps-rnav-recall.test.ts`.

### Rule review (review-1110 deps, 2026-11-10)

An adversarial pass over the demotion and promotion rules in
`src/deps/match.ts`, on synthetic hermesc fixtures only (no five-app
measurement was run; the fixes below change verdicts only in the shapes
named). Tests: `tests/gate/deps/review-1110-deps.test.ts`.

Fixed:

- **Twin rank ignored scoped dependencies.** `subtractedDependencies`
  holds sibling file names (`@s__p@1.0.0__hbc96.json`). The twin rule cut
  them at the last `@`, giving `@s__p`, which never equals `@s/p`, so "keep
  the declared dependency of another high package" never fired for a scoped
  package. `dependencyName` now parses the file name as
  `packageNameFromSigFilename` does.
- **DB-unique hits trusted the index over the loaded candidates.** The
  candidate hash index exists only for indexed layers. A package in a layer
  without one (a local or curated layer) can hold the same hash, and the
  tiny DB-unique path still counted it as unique. A hit now counts only when
  no loaded candidate of another name holds it.
- **`embedded` depended on DB order.** The host had to be high at the
  moment it was checked. With A inside B inside C (C holding too little of A
  to host it), A was demoted when judged before B and kept when judged after
  B had been demoted by C. Hosts are now the packages high when the rule
  starts.
- **The module-graph rule credited another package's module.**
  `promoteViaDependency` promoted P (zero exact hits, fuzzy form) on an app
  module that another high package Q matched exactly as its own file. That
  counts the module twice, and because promotion runs after the demotion
  rules, the twin rule never saw P. An app module whose factory, or at least
  half of whose eligible functions, are hit hashes of another high package is
  now skipped (both edge forms).

Open:

- **Twin is still order-dependent for chains.** The one-sided cover is not
  transitive: A inside B (fewer than twice its hits, so not `embedded`), B
  inside C, A not inside C. A keeps or loses `high` depending on whether B
  was demoted first. This needs function-level fixture control (about 20 / 39
  / C missing 3 of A's hits); not written. The fix is the same as for
  `embedded`: judge against the tiers at rule start.
- **Promoted packages skip every demotion rule.** `promoteViaDependency`
  runs last, so a promoted package is never checked for `container`,
  `twin` or `bundled-dist`. The fix above covers the double-counted module
  only.
- **The fuzzy edge needs no exact evidence and no hub check.** A package at
  tier `none` becomes `high` when one app module has at least 3 of its own
  file's fuzzy hashes (half of each side) and requires a module with 3 of a
  high dependency's hit hashes. For a hub dependency (`react-native`'s index
  module, required by most library files) the edge half is always true, so
  the whole decision is a fuzzy shape match. Fuzzy hashes get no ambiguity
  or generic-in-target filter. Suggested: drop fuzzy hashes held by several
  target modules, or by several loaded packages, before counting.
- **Verdicts depend on the candidate set.** `hashOwnerNames`, `embedded`,
  `twin` and now the DB-unique check look only at loaded candidates. Hop-two
  expansion or population widening can change an unrelated package's
  verdict. This is by design, but measurements that compare rule changes must
  keep the candidate set fixed.
- **The DB-unique path turns off silently.** It is off for layers without an
  index for the target HBC version and for scheme-1 files. Nothing in the
  report says so.
- **Constants tuned on one app.** `TARGET_GENERIC_COPIES` (3) and
  `TINY_PACKAGE_MIN_EXACT_COVERAGE` (0.5) were measured on Expensify only.
  `TINY_PACKAGE_MIN_DB_UNIQUE_HITS` (2) has a margin of one hit over the
  nearest false packages (`btoa`, `quickselect`). The `scattered` anchor
  clauses (all-of-module, 5 from one own file) were added after specific TP
  losses (`tslib`, `define-properties`). `AMBIGUOUS_OWNER_THRESHOLD` (20) is
  well separated (7 vs 55) and is not a concern.

Unmerged branches, reviewed as diffs:

- `deps-metamask-fp` (`inlined`): reads the dependency name with the same
  last-`@` cut as the twin rule, so `inlined` never fires for a scoped
  dependency (most of the metamask family is scoped). Use `dependencyName`.
  The live `q.score.tier === "high"` host check has the same order problem
  as `embedded` had. The branch predates deps-rnav-recall, so
  `scorePackage`'s signature will conflict.
- `deps-transitive-subtract` (closure subtraction, all or nothing): one
  target hit outside the closure (`ownHit`) keeps all the closure's code,
  and that hit is not passed through the ambiguity or generic-in-target
  filters that scoring applies. One boilerplate hash therefore turns the
  subtraction off for an impostor. Apply `isUnambiguous` to the `ownHit`
  test. The subtraction also happens only when the dependency is a loaded
  candidate.
- `deps-ambiguity-cutoff` (`independentOwnerRule`): verdicts depend on the
  environment variable `HBC2JS_AMBIG_VARIANT` in core matching code. Remove
  it or move it into a measurement tool before merging. A package counts as
  `evidenced` after a single unique hit of `minInstr` size, with no
  generic-in-target check, which is weak support for keeping a hash shared
  by 20 or more names.

### DB growth must not cost true positives (corpus-db-growth, 2026-11-09)

Adding the population-retry overlay (`db-overlay-pop2`, 1,251 path-bearing files, branch deps-population-widen-3) to db-v3-clean + `db-overlay-pop` lost true packages and added false ones. Traced per package (deb, `scoreAgainstTruth` plus a per-package probe of candidacy, tier, demotion and each hit hash's claimants) to four mechanisms:

| mechanism | TPs lost (+pop2 vs +pop, main) | FPs added |
|---|---|---|
| Copies claimed as own: a path-bearing dist file that inlines other packages (`@vitest/pretty-format` holds react-is and pretty-format, `esquery.min.js` holds estraverse), or a pathless file that carries a copy (`buffer-crc32`, `smart-buffer`: buffer's code), counts the copy as its own. It demotes the real package (`embedded`/`twin`) and confirms on the copy. The extra candidates pop2 adds bring more carriers in. | react-is (Expensify) | buffer-crc32, smart-buffer, @vitest/pretty-format (Expensify), esquery (bluesky) |
| Ambiguity cutoff growing with the candidate set: `AMBIGUOUS_OWNER_THRESHOLD` (20) counts claimants among the loaded candidates. pop2 grew MetaMask's candidates 816 -> 1,253, and the ljharb hashes went from under 20 pathless claimants to 20-21. None of these claimants is path-bearing, so the paths cannot tell copies from owners. | define-properties, es-define-property, has-symbols, hasown (MetaMask); color, react-native-gesture-handler (bluesky: 2.14.0's 23 module hits sit on factories that about 20 files share) | safe-array-concat, is-string (MetaMask, rainbow) |
| Proposal uniqueness eroded: js-base64's few unique hashes are small base64 helpers that pop2's large own-path bundles also contain (pdfjs inside officeparser, typescript/lib, terser), so the hash index no longer proposes it | js-base64 (Expensify) | none |
| Truth gap, not a scoring error: `@sentry/{replay,replay-canvas,browser-utils,feedback}` 10.71.0 hit 0.35-0.91 of their own code. Other path-bearing files attribute that code to those same packages, and @sentry/browser 10, a TP, depends on them. Expensify's truth file lists only browser/core/react/react-native. | none | the four @sentry/* (Expensify), @octokit/oauth-methods |

**Fix (first mechanism).** `matchInventory` collects, from every loaded path-bearing file's foreign modules, which packages a target hash is attributed to. It keeps an attributed package only if its own loaded signature also holds the hash as own code. For any other claimant, that hash is a copy. It is not a hit, not in the denominators and adds no owner to `hashOwnerNames`, the same as the own-file rule for foreign modules (`OwnView` in `src/deps/match.ts`). Slim signatures now keep foreign functions that hold a target hash, together with their module, so slim scoring sees the same attribution. The first cut took attributions to packages with no loaded claimant (a fork's path, a dist that inlined the code). On Expensify + pop it lost hasown, es-define-property and define-properties, and on bluesky color, react-native-svg and react-native-gesture-handler. Requiring a loaded claimant fixed that. Tests: `tests/gate/deps/corpus-db-growth.test.ts` (synthetic: the carrier demotes the real packages only when no path evidence exists, an own path-bearing file keeps its code, and an unclaimed attribution takes nothing).

**Measured** (deb, offline `scoreAgainstTruth`, sha pins matched; main 6e6a2ff vs this branch; each layered dir with its own candidate index; confirmed / TP / FP):

| bundle | base main | base fix | +pop main | +pop fix | +pop+pop2 main | +pop+pop2 fix |
|---|---|---|---|---|---|---|
| Expensify | 135 / 96 / 39 | same | 163 / 126 / 37 | 160 / 126 / 34 | 169 / 125 / 44 | 155 / 126 / 29 |
| react-navigation | 16 / 16 / 0 | same | 19 / 19 / 0 | same | 19 / 19 / 0 | same |
| bluesky | 45 / 37 / 8 | same | 53 / 45 / 8 | same | 51 / 44 / 7 | 48 / 42 / 6 |
| rainbow | 129 / 106 / 23 | same | 133 / 108 / 25 | same | 135 / 109 / 26 | same |
| MetaMask | 186 / 148 / 38 | same | 192 / 153 / 39 | same | 188 / 149 / 39 | same |

The pathless base DB scores exactly as before. On Expensify, +pop loses sax, encoding, typeorm and octokit as FPs and gains source-map-js as one. +pop2 restores react-is and drops 16 FPs, mostly buffer carriers. Expensify +pop2 now matches +pop on TPs (126) with fewer FPs (29 vs 34). Not yet met: bluesky +pop2 loses lodash.debounce and react-native-svg against main (+FP web-streams-polyfill), not traced. The ambiguity-cutoff mechanism (MetaMask's four ljharb TPs, bluesky's color and react-native-gesture-handler) is untouched. Every claimant there is a pathless file, so it needs a claimant-independent rule. Candidates for that rule: count only claimants whose recorded dependency closure does not contain another claimant, or a DB-wide rather than candidate-relative count. js-base64's proposal loss is also still open.

### Transitive dependency subtraction (deps-transitive-subtract, 2026-11-10)

`dep-subtract` removes from a package only the own code of its DIRECT
dependencies that were in the DB at a satisfying version when the file was
built, so a pathless signature keeps every grand-dependency and every
dependency the DB lacked: `is-array-buffer@3.0.5` records
`subtractedDependencies: []` and still holds call-bind, call-bound and
get-intrinsic. `tools/pkgsig/bulk/dep-closure.mjs` turns the declared
dependencies `dep-subtract` already cached (dependencies, peer, optional)
into each release's transitive closure of names, offline, written as a
layer's `dependency-closure.json` (or a file's `dependencyClosure`), so no
signature is rebuilt. A step descends only through the in-DB version that
satisfies the declared range; with any version's edges, old
which-typed-array (which depended on is-typed-array) made the two each
other's dependency and removed both. At match time a target hash that a
loaded signature of a closure member holds as own code is that member's,
handled like the DB-growth copies (not a hit, not in the denominators, no
owner). It is all or nothing per package: the closure's code is set aside
only when no hit is left outside it. Subtracting it always cost
define-properties and typed-array-buffer on MetaMask, true packages whose own
code is a few functions. A cycle (the member's closure names the package)
takes nothing. Test: `tests/gate/deps/corpus-transitive-subtract.test.ts`.

Measured offline on deb (`meas2.mjs`, full v4 farm `deps-rm/f-v4`, closure
sidecar from the four bulk `dep-cache` dirs: 18,092 closures), confirmed /
TP / FP, precision, recall. The first cut, which always subtracted, removed
is-array-buffer, fast-json-patch and typeorm (MetaMask) and typeorm (rainbow),
but lost define-properties and typed-array-buffer (MetaMask) and one bluesky
TP. All-or-nothing:

| app | before | after |
|---|---|---|
| metamask | 174 / 161 / 13, 92.5%, 21.5% | 173 / 161 / 12, 93.1%, 21.5% |
| rainbow | 114 / 108 / 6, 94.7%, 20.8% | unchanged |
| Expensify J3 | 105 / 102 / 3, 97.1%, 35.4% | unchanged |
| bluesky | 44 / 43 / 1, 97.7%, 21.7% | unchanged |
| react-navigation | 21 / 21 / 0, 100%, 27.6% | unchanged |

Only is-array-buffer goes. The other seven survive because the dependency
holding their hits has no signature to match against. call-bind,
function-bind, pako and @xmldom/xmldom have no file in the farm at all, so
the es-shim code is held only by other contaminated packages (is-regex,
fast-json-patch, jszip, mammoth). wagmi, rpc-websockets and
reactotron-react-native lose their viem, eventemitter3 and query-string hits
but keep hits outside the closure (@wagmi/core and @babel/runtime are not
loaded). The next lever is in the DB, not the matcher: build signatures for
the missing dependencies (call-bind, function-bind, get-intrinsic, pako,
@xmldom/xmldom, @wagmi/core, @babel/runtime), after which this rule removes
the hits with no matcher change. The other option is to treat code shared by
two packages that declare a common dependency (and no edge between them) as
that dependency's. It was not built: without the dependency's own signature
it is the rejected shared-hits rule plus a name match.

### Combined rule hardening (deps-combined-1110, 2026-11-10)

`review-deps-rules` and `deps-transitive-subtract` (with deps-metamask-fp and
deps-db-growth) merged, then four gaps closed, each with a synthetic test in
`tests/gate/deps/deps-combined.test.ts`. `inlined` now reads dependency
names with `dependencyName()` (a scoped `@s__p@v__hbcN.json` entry never
matched `@s/p`), and its hosts are the packages high when the rule starts,
so a host inlined in its own dependent (R declares Q declares P, one dist
file) still explains P whatever the DB order. `twin` takes the explaining
twin from the same start-of-rule set: in a chain A ~ B ~ C with A not a twin
of C, A went to B only when A was judged before B lost to C. The closure
subtraction kept every closure hash when any one own hash sat outside the
closure; the own hashes must now be at least two distinct hashes that
`scorePackage` would count (eligible size, not generic in the target, held
by fewer than `AMBIGUOUS_OWNER_THRESHOLD` names before the views exist, an
upper bound on `hashOwnerNames`). Packages the edge rule promotes went
straight to high after every demotion: a second `demoteExplained` pass runs
`container`, `twin` and `bundled-dist` on them only, with every high package
still able to explain (two forks promoted through the same app module were
both confirmed). `scattered` and `few-distinct` stay off for them: the
promotion exists for packages whose own exact evidence is a small file.

Measured offline on deb (`meas2.mjs`, full v4 farm with the closure sidecar,
`deps-transub-farm`, the same DB for every column), confirmed / TP / FP,
precision, recall:

| app | main | integrate-1110a | review-deps-rules | deps-combined-1110 |
|---|---|---|---|---|
| react-navigation | 21 / 21 / 0, 100%, 27.6% | 22 / 22 / 0, 100%, 28.9% | same as integrate | same as integrate |
| Expensify J3 | 107 / 102 / 5, 95.3%, 35.4% | 107 / 102 / 5, 95.3%, 35.4% | 106 / 101 / 5, 95.3%, 35.1% | 104 / 101 / 3, 97.1%, 35.1% |
| bluesky | 46 / 45 / 1, 97.8%, 22.7% | 47 / 46 / 1, 97.9%, 23.2% | same as integrate | 44 / 43 / 1, 97.7%, 21.7% |
| rainbow | 115 / 108 / 7, 93.9%, 20.8% | 116 / 109 / 7, 94.0%, 21.0% | same as integrate | 115 / 109 / 6, 94.8%, 21.0% |
| MetaMask | 176 / 162 / 14, 92.0%, 21.6% | 179 / 165 / 14, 92.2%, 22.0% | same as integrate | 176 / 164 / 12, 93.2%, 21.9% |

FPs gone: globalthis and readable-stream (Expensify), d3-geo (rainbow),
fast-xml-builder and is-array-buffer (MetaMask). Five TPs lost against
integrate-1110a, traced by re-running with one rule switched off:
abort-controller (Expensify) goes in review-deps-rules already (its
no-promotion-on-another-package's-module rule). react-native-gesture-handler
and react-native-svg (bluesky) and readable-web-to-node-stream (MetaMask) are
lost to the corpus-db-growth attribution: with `attributed` emptied all three
come back, and on bluesky and MetaMask that rule removes no FP in this
measurement (MetaMask 177 / 165 / 12 without it). lodash.throttle (bluesky)
is lost to the stricter closure own-evidence check: back with the old
one-hash rule or without the closure sidecar, not yet traced to the
package whose view changed. Open: the db-growth attribution needs a
bluesky/MetaMask trace before the next merge; the edge-promotion second pass
and the twin/inlined start-of-rule changes cost nothing measured.
