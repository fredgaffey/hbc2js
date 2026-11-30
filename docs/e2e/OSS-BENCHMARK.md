# OSS ground-truth benchmark

The north-star metric: **how close is the
decompiled `src/` tree to the app's own repo**, for public-source React
Native apps we have a Hermes bundle for. `tools/e2e/oss-benchmark.mjs` runs
the full pipeline — decompile → `--split` → `deps --offline` →
`segregate` (docs/specs/08-segregation.md) — on each configured app and
scores the result against ground truth pulled from the app's committed
source map.

## Run it

```sh
node tools/e2e/oss-benchmark.mjs                          # markdown table, all configured apps
node tools/e2e/oss-benchmark.mjs --app react-navigation-example-0.85.3 --json
```

`--app <name>` restricts to one app (name must match an entry in the `APPS`
array); `--json` emits the full scorecard instead of the summary table.

## Adding an app

Append an entry to the `APPS` array in `tools/e2e/oss-benchmark.mjs`:

```js
{ name: "my-app", hbc: "<path to .hbc>", map: "<path to .map>" | null }
```

- `map: null` is valid — the benchmark still reports pipeline-only numbers
  (module counts, dirs created, readability) but every ground-truth field
  (`classification`, `naming`, `structure`) comes back `null`. Use this for
  an app you have a bundle for but no source map (e.g. `rn-template-0.72`
  today — see the follow-up below).
- If the app is a monorepo where library packages live as workspace-linked
  sibling source (not under `node_modules/`, e.g. react-navigation-example's
  pnpm workspace, where react-navigation's own packages are `/packages/*`
  next to the demo app's `/example/*`), set `appSourcePrefix` to the one
  prefix that is genuinely app code. Without it, "not under `node_modules/`"
  is the app-source test, which is correct for a plain npm/yarn app but
  would wrongly count sibling library packages as app code in a monorepo.

**Follow-up (needs network/build):** add 2-3 more clonable OSS RN
apps (an Expo example, a small react-navigation demo) that build with
`npx expo export` / Metro to get a fresh bundle + map pair, rather than
relying only on the two bundles already committed to `tests/fixtures/bundles/`.

## What each score means (and its caveat)

**Classification (app vs library).** The brief asked for per-module
precision/recall against the `.map`. That needs a module-id → source-map
index alignment, and (as `tools/e2e/name-accuracy.mjs`'s header documents)
no such alignment reliably exists for these bundles — hand-verified: a
source map index does not correspond to the Metro module id of the same
number. Fabricating one would produce a precise-looking but false number, so
this benchmark reports two honest, weaker things instead:

- `libraryPackagePrecision` / `libraryPackageRecall`: **package-level**, not
  module-level. Precision = of the `node_modules`-bucket modules `deps`
  named a package for, what fraction of those package names are real
  dependencies of the app (appear under a `node_modules/<pkg>/` path in the
  map). Recall = of the real dependencies the map shows, what fraction did
  `deps` name at least one module for.
- `aggregateRateAgreement`: a coarse sanity check only — the pipeline's
  library-module fraction vs the map's library-source fraction. No
  per-module claim.

One more wrinkle this benchmark corrects for: pnpm hoists real packages
under `node_modules/.pnpm/<key>/node_modules/<pkg>/...` — the *first*
`node_modules/` segment in a path like that is the pnpm store directory
(`.pnpm`), not a package name, so package extraction uses the *last*
`node_modules/` occurrence in a path.

**Naming closeness (fuzzy).** Reuses `tools/e2e/name-accuracy.mjs`'s
`similarity()` (mean of normalised-Levenshtein and token-set Jaccard on
tokenised basenames) rather than reimplementing it. Each recovered `src/`
module name is scored against the single best-matching real app basename
in the map (not an id-verified pairing — same caveat as that script).
`meanFuzzySimilarity` is the mean across all named `src/` modules;
`pctAtLeast08` is the share scoring ≥ 0.8 (a "recognisable" name).

**Structure.** Whether the pipeline created each of `src/screens`,
`src/store`, `src/navigation`, and (a weak proxy) whether any real app
source path contains that segment as a directory name.

**Readability proxies.** `rN`/1k lines, `Reflect.apply(`/1k lines, `_fnN`/1k
lines — counted only over the segregated `src/` bucket's own text (library
code excluded), mirroring `tools/app-metrics.mjs`'s convention.

## Current numbers
Baseline: `docs/e2e/oss-benchmark-baseline.json` (produced by this benchmark
run — regenerate with the run command above; regeneration is approved as a batch, like any other golden file). Ratcheted by `tests/sweep/e2e/oss-benchmark.test.ts`.

| metric | value |
| --- | --- |
| modules | 1782 (829 library, 726 src, 227 unclassified) |
| classification precision (package-level) | 52.2% (n=605 modules with a guessed package) |
| classification recall (package-level) | 6.1% (6/66 real dependencies named) |
| naming mean fuzzy similarity | 0.658 |
| naming % ≥ 0.8 | 8.6% |
| structure: `src/screens` created | yes (real app has a `screens`-named path: yes) |
| structure: `src/store` created | no (real app: no) |
| structure: `src/navigation` created | yes (real app: no — screens/navigators live under other paths in this app) |
| readability: `rN`/1k lines | 1298.8 |
| readability: `Reflect.apply(`/1k lines | 28.4 |
| readability: `_fnN`/1k lines | 35.9 |

## Unseen-app corpus: export, install, bundle, boot (0.1.2)

Ten React Native apps taken from F-Droid's published release APKs (sha256
checked against the F-Droid index), each with the exact source commit F-Droid
built from; none was used while developing hbc2js. For each app the pipeline
is: `hbc2js export --instrument=modules --substitute none` → every exported
file parses → `npm install` → `npx react-native bundle --platform android
--dev false` → `hbc2js equiv --boot <app.hbc> <export> --phase register`.
EQUIVALENT means the original bytecode and the exported source register the
same module factories and app keys, in the same order, under the same stub
host. Run on the Linux box (32 cores), release-0.1.2 code.

| app | licence | Expo/bare | bytecode | functions | export | parses | install | bundle | boot (register) |
|---|---|---|---|---|---|---|---|---|---|
| Standard Notes | AGPL-3.0 | bare | 96 | 16,532 | 26 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Notesnook | GPL-3.0 | bare | 96 | 48,680 | 21 s | ✓ | ✓ | ✓ | INCONCLUSIVE: Re.Pack (rspack) build; export now splits it (spec 36, see below), but the original does not boot under the stub host (Re.Pack's guarded require swallowed two stub-host throws; the v96-VM regex property escape (#37611) is closed by a VM stand-in, a boot-phase `reportFatalError` now surfaces as the boot error (#37613), and the original then stopped at `MMKVStorage bindings not installed`, addressed by install-time JSI globals (#37612); device-info constants (#37615) and a register-named `getEnforcing` (#37616) then carry it to about 1,300 factories; an empty-store JSI global (#37617) and three manifest gaps (#37620-#37622) then let it finish boot (about 1,650 factories) but recorded no app key (#37626) until the boot hook saw RN 0.82's non-configurable AppRegistry getters through react-native's lazy index getter (#37718); the original now registers its three keys and the verdict is DIVERGENT: the export registry throws `module 66801 is not registered` 49 factories in (#37733); spec 36 Open) |
| Breathly | MPL-2.0 | Expo | 98 | 8,591 | 22 s | ✓ | ✓ | ✓ | EQUIVALENT (run phase too) |
| LessPass | GPL-3.0 | bare | 96 | 10,971 | 14 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Colota | AGPL-3.0 | bare | 98 | 18,758 | 73 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Formulus | MIT | bare | 96 | 25,403 | 75 s | ✓ | ✓ | ✓ | EQUIVALENT |
| AwakeOnLAN | GPL-3.0 | bare | 96 | 7,099 | 22 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Bangumi | MIT | Expo (RN 0.66) | 84 | 34,285 | 190 s | ✓ | ✓ | ✓ | EQUIVALENT (re-measured on fix-a08: 3,172 factories, app key `main`) |
| SyncUp | MPL-2.0 | Expo | 98 | 11,026 | 37 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Spix | AGPL-3.0 | Expo | 96 | 34,742 | 106 s | ✓ | ✓ | ✓ | EQUIVALENT |

9 of 10 boot EQUIVALENT in the 0.1.2 run (see "Re-run on 6c11702" below for the 23-app count: 18 of 23); the tenth (Notesnook) is a
Re.Pack/rspack bundle. Since spec 36 (`repack-1129`) export splits it: 3,718
webpack factories, 18 startup ids from the runtime, 0 files that fail to
parse, `npm install` and the offline Metro bundle both succeed. `equiv --boot`
is INCONCLUSIVE because the **original** does not boot under the stub host.
Its first gap (`repack react-native module was not found.`: the native
manifest missed ScriptManager) is fixed (`repack2-1129`); it now stops at
`Cannot read property 'BackgroundSync' of undefined`: Re.Pack's guarded
require had swallowed a regex property escape the v96 VM lacks and MMKV's
JSI binding check (both now stood in by the stub host; a fatal reported
during boot now ends the boot instead of hiding).
The boot probe now hooks a webpack original's `factory.call(...)`, and
rspack's inlined entry-module body is exported as `src/_hbc/entry.js`, run
last (#37607). The original now finishes boot under the stub host and
registers its app keys (#37626, #37718); the export side diverges at its
7th projected entry and its registry misses module 66801 (#37733, spec 36
"Open"). Bangumi needed the pre-0.70 Metro line and `@babel/runtime` in the
export's toolchain, a stand-in for reanimated 2's startup JSI global, and an
offline bundle that uses RN 0.66's own transformer and polyfills (resolved rows
in `docs/BUGS.md`).
Corpus app a11 (Expo, RN 0.81.5, HBC 96; not in the table above) was DIVERGENT
(1222 vs 1220 factories): its bundle runs Expo's prelude polyfills, including
a web-streams polyfill that defines `ReadableStream`, and the export did not
carry them. Since spec 29 §4.7 (branch `a11-1130`) the export writes them as
decompiled `src/_hbc/polyfills/fn<N>.js` files listed in `metro.config.js`,
and a11 boots EQUIVALENT: 1222/1222 factories, app keys `LogBox`, `main`.

### Corpus extension (2026-11-30, main edf5703; a19-a23 on main 5251d88)

Thirteen more F-Droid release APKs with Hermes bytecode (found by scanning the
F-Droid index for apps whose build recipes use React Native tooling, then
checking `assets/index.android.bundle` for the HBC magic), same pipeline,
same stub host. Each source commit is the one F-Droid built from.

| app | licence | Expo/bare | RN | bytecode | functions | export | parses | install | bundle | boot (register) |
|---|---|---|---|---|---|---|---|---|---|---|
| Paperless Native | GPL-3.0 | Expo | 0.81.5 | 96 | 16,866 | 39 s | ✓ | ✓ | ✓ | DIVERGENT at edf5703: 1,222 original factories vs 1,220 exported (EQUIVALENT after the polyfill fix above) |
| Demodulate | GPL-3.0 | bare | 0.79.6 | 96 | 17,994 | 474 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Sidecoin | MIT | bare (monorepo) | 0.81.1 | 96 | 19,216 | 139 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Controlloid | GPL-3.0 | bare | 0.61.3 | 62 | n/a | n/a | n/a | n/a | n/a | FAIL at parse: bytecode version 62 has no layout (`E_LAYOUT_NO_CANDIDATE`) |
| elfeed-cljsrn | Apache-2.0 | bare, ClojureScript | 0.71.11 | 90 | n/a | n/a | n/a | n/a | n/a | FAIL at parse: `E_SECTION_OVERRUN` in the debug-info section |
| Folder Player | MIT | Expo | 0.86.3 | 98 | 6,953 | 34 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Drag Tree | MIT | Expo | 0.81.5 | 96 | 11,671 | 23 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Duetto | GPL-3.0 | bare | 0.76.5 | 96 | 10,071 | 26 s | ✓ | ✓ | ✓ | EQUIVALENT |
| VaultX | MIT | Expo | 0.85 (inferred) | 98 | 12,618 | 220 s | ✓ | ✗ ERESOLVE | n/a | INCONCLUSIVE: original needs native module `ExpoFetchModule` (original boots since bootgaps-1130; export side still blocked by the install) |
| FocusBuddy | GPL-3.0 | Expo | 0.78 (inferred) | 96 | 25,076 | 308 s | ✓ | ✓ | ✓ | INCONCLUSIVE: original boot killed by SIGTERM, no trace (loaded host) (EQUIVALENT after bootgaps-1130: the boot timeout, 669 factories) |
| Fediplan | GPL-3.0 | Expo | 0.76 (inferred) | 96 | 19,744 | 84 s | ✓ | ✓ | ✓ | INCONCLUSIVE: original throws `Cannot read property 'map' of undefined` under the stub host (EQUIVALENT after bootgaps-1130, 1,841 factories) |
| Do The Thing | GPL-3.0 | Expo | 0.85 (inferred) | 98 | 12,171 | 66 s | ✓ | ✗ ERESOLVE | n/a | INCONCLUSIVE: original needs native module `ExpoFetchModule` (original boots since bootgaps-1130; export side still blocked by the install) |
| SilverDict | GPL-3.0 | Expo | 0.72 (inferred) | 96 | 12,164 | 25 s | ✓ | ✓ | ✓ | INCONCLUSIVE: original throws `Cannot read property 'language' of undefined` under the stub host (EQUIVALENT after bootgaps-1130, 663 factories) |

The two parse failures and the a11 divergence are filed as findings (clusters
`boot-divergent-missing-factories-a11`, `hbc62-unsupported-layout`,
`hbc90-debuginfo-overrun`), as are the a19-a23 problems
(`deps-peer-conflict-npm-install`: `@react-navigation/native@7.0.0` inferred
against `stack@7.10.24`'s `^7.3.18` peer; `boot-stub-missing-expo-native-ExpoFetchModule`;
`boot-original-killed-sigterm-no-trace`; two stub-host gaps). The INCONCLUSIVE
rows say the stub host could not boot the original, not that the export is
wrong. RN versions marked inferred are the exporter's dependency inference
(its numbers can differ from the real one: Folder Player infers 0.85.3 for a
true 0.86.3); the others come from the app's repo. Every row here exported
and parsed; 6 of 13 booted EQUIVALENT, 1 is DIVERGENT (fixed since).

Follow-up (bootgaps-1130): the five a19-a23 boot gaps were stub-host gaps
and one harness bug, fixed generally. a19/a22: Expo's `export const X =
requireNativeModule("X")` decompiles with the name hoisted into a register
statements before the call, so the manifest never saw the module; the lookup
now resolves the register's last literal. a23: a legacy `NativeModules.X`
bind whose fallback only logs "Did you run 'react-native link'?" is now
evidence of a required module, and localization modules answer with an en-US
device locale (constants plus sync getters such as `getLocales()`). a21:
locale constants, RN core's `getSupportedPerformanceEntryTypes()` and Expo
sandbox directory constants (`defaultDatabaseDirectory`). a20: the SIGTERM was
the boot timeout; `runHermes` never recognised `execFileSync`'s timeout
(`code: "ETIMEDOUT"`, no `killed` flag), so the reason read as a bare signal,
and the fixed 10 s budget was shorter than the 18 MB decompile needs on a
loaded host (24 s). The budget is now 10 s + 2 s per MB of boot source
(`HBC2JS_BOOT_TIMEOUT_MS` overrides) and a timeout says so.

Also EQUIVALENT outside the corpus: Ignite (MIT, Expo, both phases) and
BlueWallet (MIT, bare RN 0.88, register phase). Every decompiler bug the
corpus exposed on the way (about twenty) has a construct fixture and a gate
test; see `CHANGELOG.md`.

### Re-run on 6c11702 (2026-11-30)

All 23 corpus apps re-run through export, `npm install`, offline bundle and `equiv --boot --phase register` on the Linux box with main 6c11702 (`HBC2JS_WORKERS=3`, one app at a time). **18 of 23 EQUIVALENT, 4 INCONCLUSIVE, 1 FAIL at parse, none DIVERGENT.** Every app exported, parsed (0 bad files), installed and bundled except Controlloid (parse fail). Two INCONCLUSIVE rows are regressions against the earlier run (stub-host gaps on the original, not evidence against the export). Both are fixed and re-measured EQUIVALENT at 88ed4977 (a05: stub-host constant gap, b55fa14b; a21: reg-split computed-key bug plus a manifest lookup form, a21reg-1130), so the tally there is **20 of 23 EQUIVALENT**. a01, a03, a20 and a23 were re-checked at 88ed4977 and are still EQUIVALENT. a19 and a22 now install and boot EQUIVALENT; a20 (previously INCONCLUSIVE) is EQUIVALENT.

| app | bytecode | functions | export | parses | install | bundle | boot (register) |
|---|---|---|---|---|---|---|---|
| Standard Notes | 96 | 16,532 | 26 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Notesnook | 96 | 48,680 | 124 s | ✓ | ✓ | ✓ | INCONCLUSIVE: original throws `TypeError: undefined is not a function` under the stub host (Re.Pack). Unchanged at 88ed4977, so b55fa14b did not fix it (finding `corpus3-boot-original-undefined-not-fn-a02-repack`, open) |
| Breathly | 98 | 8,591 | 37 s | ✓ | ✓ | ✓ | EQUIVALENT |
| LessPass | 96 | 10,971 | 27 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Colota | 98 | 18,758 | 106 s | ✓ | ✓ | ✓ | EQUIVALENT (2352/2352 factories) at 88ed4977 (branch a21reg-1130 on b55fa14b); on 6c11702 INCONCLUSIVE: original threw `TypeError: undefined is not a function`, a stub-host gap fixed in b55fa14b (finding `corpus3-regress-boot-original-undefined-not-fn-a05`, fixed) |
| Formulus | 96 | 25,403 | 89 s | ✓ | ✓ | ✓ | EQUIVALENT |
| AwakeOnLAN | 96 | 7,099 | 14 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Bangumi | 84 | 34,285 | 237 s | ✓ | ✓ | ✓ | EQUIVALENT |
| SyncUp | 98 | 11,026 | 58 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Spix | 96 | 34,742 | 151 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Paperless Native | 96 | 16,866 | 28 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Demodulate | 96 | 17,994 | 174 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Sidecoin | 96 | 19,216 | 131 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Controlloid | 62 | n/a | n/a | n/a | n/a | n/a | FAIL at parse: bytecode version 62 has no layout (`E_LAYOUT_NO_CANDIDATE`), unchanged |
| elfeed-cljsrn | 90 | 13,316 | 447 s | ✓ | ✓ | ✓ | INCONCLUSIVE: HBC 90 now parses, exports, installs and bundles; original stops at `[Reanimated] The native part of Reanimated doesn't seem to be initialized` (finding `boot-stub-missing-reanimated-native-part-a15`) |
| Folder Player | 98 | 6,953 | 20 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Drag Tree | 96 | 11,671 | 19 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Duetto | 96 | 10,071 | 28 s | ✓ | ✓ | ✓ | EQUIVALENT |
| VaultX | 98 | 12,618 | 219 s | ✓ | ✓ | ✓ | EQUIVALENT (ERESOLVE fixed) |
| FocusBuddy | 96 | 25,076 | 133 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Fediplan | 96 | 19,744 | 83 s | ✓ | ✓ | ✓ | EQUIVALENT (1841/1841 factories) at 88ed4977 (branch a21reg-1130); on 6c11702 INCONCLUSIVE: a decompiler bug, not a stub gap. reg-split did not rename registers inside computed object-literal keys (`{[exports.State.UNDETERMINED]: …}`, fixture 681), on both the decompiled original and the export. The native manifest also missed a `Reflect.apply(…requireNativeModule, r, ["ExpoLocalization"])` lookup. Both were masked until #37613 (finding `corpus3-regress-boot-original-UNDETERMINED-undefined-a21`, fixed) |
| Do The Thing | 98 | 12,171 | 79 s | ✓ | ✓ | ✓ | EQUIVALENT (ERESOLVE fixed) |
| SilverDict | 96 | 12,164 | 30 s | ✓ | ✓ | ✓ | EQUIVALENT |
