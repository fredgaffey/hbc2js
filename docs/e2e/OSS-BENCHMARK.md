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
| Notesnook | GPL-3.0 | bare | 96 | 48,680 | 21 s | ✓ | ✓ | ✓ | INCONCLUSIVE: Re.Pack (rspack) build; export now splits it (spec 36, see below), but the original does not boot under the stub host (Re.Pack's guarded require swallowed two stub-host throws; the v96-VM regex property escape (#37611) is closed by a VM stand-in, a boot-phase `reportFatalError` now surfaces as the boot error (#37613), and the original then stopped at `MMKVStorage bindings not installed`, addressed by install-time JSI globals (#37612); spec 36 Open) |
| Breathly | MPL-2.0 | Expo | 98 | 8,591 | 22 s | ✓ | ✓ | ✓ | EQUIVALENT (run phase too) |
| LessPass | GPL-3.0 | bare | 96 | 10,971 | 14 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Colota | AGPL-3.0 | bare | 98 | 18,758 | 73 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Formulus | MIT | bare | 96 | 25,403 | 75 s | ✓ | ✓ | ✓ | EQUIVALENT |
| AwakeOnLAN | GPL-3.0 | bare | 96 | 7,099 | 22 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Bangumi | MIT | Expo (RN 0.66) | 84 | 34,285 | 190 s | ✓ | ✓ | ✓ | EQUIVALENT (re-measured on fix-a08: 3,172 factories, app key `main`) |
| SyncUp | MPL-2.0 | Expo | 98 | 11,026 | 37 s | ✓ | ✓ | ✓ | EQUIVALENT |
| Spix | AGPL-3.0 | Expo | 96 | 34,742 | 106 s | ✓ | ✓ | ✓ | EQUIVALENT |

9 of 10 boot EQUIVALENT; none DIVERGENT; the tenth (Notesnook) is a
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
The boot probe now hooks a webpack original's `factory.call(...)`; rspack's
inlined entry-module body is still reduced to its require calls (spec 36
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
Also EQUIVALENT outside the corpus: Ignite (MIT, Expo, both phases) and
BlueWallet (MIT, bare RN 0.88, register phase). Every decompiler bug the
corpus exposed on the way (about twenty) has a construct fixture and a gate
test; see `CHANGELOG.md`.
