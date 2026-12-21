# Testing — the equivalence harness (M3)

This is the how-to for `src/harness/**` — the typed promotion of `tools/equiv/`
per `docs/specs/06-harness.md`. Read that spec first for the design rationale;
this document is the operator's manual: how to run each tier, what the trace
format and verdicts mean, how to add a fixture, and where this port
deliberately differs from the spec's literal text (and why).

## Running the tiers

```sh
npm test                 # gate tier only (fast, every commit)
npm run test:gate        # same as above, explicit
npm run test:sweep       # sweep tier (nightly/on demand — HBC2JS_TIER=sweep)
npm run test:all         # gate + sweep together

hbc2js gate                              # CLI: run the gate tier directly
hbc2js gate --json                       # machine-readable TierReport
hbc2js gate --only 01-if-else-chain      # restrict to named fixtures
hbc2js gate --versions 94,99             # restrict to HBC versions
hbc2js sweep                             # CLI: run the sweep tier
```

`hardened` and `local-corpus` are not separate CLI subcommands (per this
milestone's task boundary: "add `hbc2js gate|sweep` subcommands only") — run
them via the `runTier()` API directly, e.g. in a script or a test:

```ts
import { runTier } from "./src/harness/tiers.ts";
const report = await runTier({ tier: "hardened" });
```

`HBC2JS_REQUIRE_ORACLES=1` makes any hermesc/Hermes-VM-dependent test throw
instead of skip when the tool is missing — the existing
`tests/support/tiers.ts` convention, honoured throughout this harness's own
tests.

## Gate speed
`tests/gate/decompile/equivalence.test.ts` (T2, review-M4-H1's real-decompiler
acceptance run) used to be the gate's dominant cost — long enough that a plain
`npm test` could take 3+ minutes, and under the two regressions below, could
fail to terminate at all. In isolation it is now **~8s** (was unbounded/3+
min); the full 5-version matrix (moved to sweep, see below) is **~26s**. Three
changes, all in `src/harness/**`:

1. **`runHermesAsync` (`src/harness/hermes-vm.ts`), used by `ladder.ts`'s
   trace oracle instead of the old `runHermes`.** The Hermes-VM cross-check
   used `execFileSync` — synchronous, blocking Node's one event loop for its
   entire timeout window. `tiers.ts`'s `runTier` already pools fixtures at
   `cpus - 1` concurrency, but every one of those "concurrent" tasks shares
   one JS thread: the instant *any* of them hit the sync VM call, every other
   pending `runProgram`/VM call in the whole process stalled too, so the pool
   was serial in practice. `execFile` (async, callback-based) fixed this;
   `runHermes` itself is untouched (`src/cli.ts` and two test files call it
   directly, outside the pooled path).
2. **Gate vs sweep: which HBC versions.** The gate (`npm test`, every commit)
   now runs every construct fixture (plain + `.min`) plus `hermes-dec-sample`
   at `GATE_VERSIONS = [94, 99]` only — the representative subset
   `docs/HBC-FORMAT.md` calls out: v98's "two header layouts/tables" is the
   same split v94-vs-99 already crosses (v98's own remaining ambiguity is a
   *parser* concern, `KNOWN_AMBIGUOUS_V98`/`--force-v98-table`, not a
   distinct execution-semantics family), and v99 itself probes between its
   own two opcode tables per fixture. 84 and 96 are interpolations, not a new
   axis. The full 84/94/96/98/99 matrix moved to
   `tests/sweep/decompile/sweep.test.ts`'s new **T2-full** test (`npm run
   test:sweep`), so no version combination goes unchecked — just not on the
   per-commit critical path. 0-DIVERGENT is still enforced at both scopes.
3. **Two real `src/passes` regressions, found while measuring this, excluded
   non-silently.** `src/harness/tiers.ts`'s `KNOWN_HANGS` and
   `KNOWN_WRONG_OUTPUT` tables (both fully documented inline) exclude exactly
   three (fixture, version) combinations from every tier's *real-decompiler*
   run (the identity self-test is unaffected — it never calls `decompile()`):
   - `37-destructuring-array` (every version) and
     `48-optional-chaining-nullish` (v84/v94 only): `decompile()` never
     returns — confirmed as a genuine infinite loop (killed after 10 minutes
     on an otherwise idle machine), not mere slowness.
   - `01-if-else-chain.min` (v84/v94 only): decompiles to code that produces
     the *wrong output* (`-5 -> undefined` instead of `-5 -> negative`) —
     verified against the Hermes VM trace oracle, reproducible, not a flake.

   Both isolated to `src/passes/**` with `decompile(bytes, {..., passes:
   {none: true}})`: every case finishes in under 20ms with M5's passes
   disabled. Neither is this task's to fix (`src/passes/**` is out of scope
   here) — see `docs/BUGS.md`. Every
   exclusion appears in `TierReport.skippedByDesign` (`npm test`'s
   console.log always prints its count), the same non-silent mechanism a
   documented `versions.txt` compile failure already uses — nothing is
   dropped quietly. **`tests/gate/decompile/pipeline.test.ts`, `regressions.test.ts`
   and `review-M4-C1.test.ts` call `decompile()` directly (via
   `tests/support/m4.ts`'s `m4Binaries`), bypassing `tiers.ts` entirely — they
   are not protected by `KNOWN_HANGS`/`KNOWN_WRONG_OUTPUT` and will still hang
   on the two infinite-loop fixtures.** Those files are outside this task's
   owned surface (`tests/gate/decompile/equivalence.test.ts` only); until the
   underlying `src/passes` bug is fixed, a plain `npm test` across the *whole*
   gate can still fail to terminate even though T2 itself is fast.

   **Update (2026-08-31): both tables are gone.** The hangs were fixed with
   label-clean's re-enablement (`KNOWN_HANGS` removed then), and consolidation
   item 3 fixed the wrong output — expr-rebuild's dead-store scan stepped past
   an `if` that `break`s out of the site (`src/passes/expr-rebuild/match.ts`,
   `StepVerdict`) — and the class accessor-pair emit bug
   (`58-class-accessor-pair-split`, `src/emit/lower.ts`), then deleted
   `KNOWN_WRONG_OUTPUT` and its helper. `skippedByDesign` now lists
   documented `versions.txt` compile failures only; every fixture that
   compiles runs through the real decompiler in every tier.

## The four tiers (D13, D16)

| Tier | Inputs | Oracles | Reference | Where |
|---|---|---|---|---|
| `gate` | `constructs/*/vNN.hbc` + `.min.hbc` + `hermes-dec-sample` | syntax, trace, fuzz, roundtrip | `chooseReference` (D14) | `tests/gate/harness/tiers.test.ts` |
| `hardened` | `constructs/*/vNN.obf.hbc` | syntax, trace | `expected.txt`-equivalent (obfuscated source is behaviour-identical by construction) | `tests/sweep/harness/sweep.test.ts` |
| `sweep` | `bundles/**` | syntax, roundtrip only | n/a — bundles have no hand-written source | `tests/sweep/harness/sweep.test.ts` |
| `local-corpus` | `tests/fixtures/local-corpus/**` (gitignored) | syntax, roundtrip | n/a | `tests/sweep/harness/sweep.test.ts` — **INCONCLUSIVE, never skipped-as-pass, when absent** |

Every tier takes a `decompiler: DecompilerFn` option
(`(input) => candidateJsSourceText`). Until M4 exists, the default is
`identityDecompiler` — the candidate *is* the fixture's own `source.js` — which
lets the gate prove the harness itself: identity must PASS everything it can
(see "Known limitations" below for what it can't), and a deliberately mutated
candidate must DIVERGE. Once a real decompiler exists, pass it as
`decompiler` and the exact same tiers/oracles measure it.

## Verdicts

Three-valued at the trace level (`src/harness/compare.ts`'s `TRACE_VERDICT`):
`EQUIVALENT | DIVERGENT | INCONCLUSIVE`. **INCONCLUSIVE never counts as a
pass** — a timeout, a record cap, or a trace with no observable evidence
(no output, no error, no globals, no non-`undefined` return) is INCONCLUSIVE,
not EQUIVALENT. This is the guard against docs/EQUIVALENCE.md's R3 failure
mode: two truncated traces with an identical prefix comparing as "equal".

Four-valued at the oracle-ladder / tier level (`src/harness/ladder.ts`'s
`VERDICT`): `PASS | DIVERGENT | INCONCLUSIVE | ERROR`. `ERROR` is a harness
failure (the decompiler threw, hermesc is missing where required, an
unexpected exception) — distinct from `DIVERGENT`, which means the oracle ran
and found the candidate wrong. A `CheckResult.verdict` is the worst of the
oracles that ran; `CheckResult.caveats` lists any known-divergence construct
whose would-be DIVERGENT was downgraded to PASS (see below) — always
non-silent, always reported, never dropped.

## The oracle ladder (§2)

Cheapest and most specific first, stopping at the first real (non-caveated)
DIVERGENT or ERROR:

0. **syntax** — `node --check` the candidate.
1. **trace** — execution-trace equivalence (D2): the candidate and the
   fixture's own `source.js`, run in the same deterministic sandbox
   (`src/harness/sandbox.ts`), traced and compared record-by-record. When the
   reference policy says a matching Hermes VM exists, its trace of the
   *original bytecode* is an additional cross-check — a mismatch there is
   downgraded to a caveat (not a failure) for a construct
   `reference-policy.ts` already knows diverges from spec/Node at that
   version; otherwise it's a real DIVERGENT (the candidate itself is wrong,
   not merely different from source.js).
2. **fuzz** — differential calls into every function the program leaves on
   the global object (shares step 1's process run).
3. **roundtrip** — decompile candidate already done; recompile it with
   `hermesc` at the fixture's own version and embedded filename, decode both
   the original and the recompiled `.hbc` with `src/disasm`'s own
   parser/decoder, and diff a normalised per-function form. Reported as a
   ratchet (`exactFunctions/totalFunctions`), never a gate on absolute score
   — only a regression against `tests/golden/roundtrip-baseline.json` fails
   CI (`tests/sweep/harness/roundtrip-ratchet.test.ts`, HA-10).

## The trace format (§5)

NDJSON, one record per line, `k` (kind) discriminates:
`meta | out | hostset | call | yield | settle | tick | err | unhandled | ret |
globals | limit | end` — see `src/harness/trace.ts` for the exact shape of
each. `meta` carries a format version (`v: 1`) and the producing engine
string; it is never part of a comparison (`isComparable`). A trace also
carries a `kind`: `"full"` (Node sandbox — everything observable) or
`"print-only"` (bare Hermes VM — only what the program printed plus its
terminating error, because Hermes's `-b` path has no injectable prelude).
Comparing a print-only trace against a full one always compares the **print
projection of both, joined then re-split** — never record-by-record, because
one multi-line `print()` call is one record on the Node side and several
lines of raw Hermes stdout (HA-07; regression-tested against the exact shape
`43-template-literals` would break with a naive per-record compare). The
projection on both sides is the print lines **plus `uncaught <Name>` when the
program died of an uncaught throw** — `printProjection` (`trace.ts`, from the
main-phase `err` record) and `hermesPrintProjection` (`hermes-vm.ts`, from the
`Uncaught <Name>: …` report Hermes writes to stderr, kept apart from stdout).
Name only: the two engines word the same error differently (V8 "Cannot read
properties of null (reading 'x')", Hermes "Cannot read property 'x' of
null"), which is the same unsoundness `--relax error-messages` exists for. A
legitimately-throwing program is therefore PASS when the candidate throws the
same type at the same point, DIVERGENT when it doesn't throw or throws another
type (`tests/gate/harness/ladder-uncaught.test.ts`; CONSOLIDATION 25 — before
this, the candidate's print-only projection was compared against the VM's raw
stdout+stderr, so every such program looked DIVERGENT).

**Value encoding** (`makeEncoder`, `src/harness/trace.ts`) is deterministic,
side-effect-free, and never invokes a getter or reads `.stack`: `-0 !== 0`,
`1n !== 1`, `'1' !== 1`, `NaN` renders stably, own-property order is
preserved (unless `--relax key-order`), cycles get bounded first-encounter
ids, functions render as `[kind name/arity]`.

**Relaxations** — a refinement relation, not a convenience:

| Relax flag | Sound? | Default |
|---|---|---|
| `fn-names` | yes — names are erased by Hermes, recovery is out of scope | **on** |
| `key-order` | no — masks a genuine emitter bug | off |
| `error-messages` | no — masks a bad message reconstruction | off |

**Golden traces** (`src/harness/golden.ts`): `checkGoldenTrace(path, trace)`
compares against a committed NDJSON file, rewriting it only under
`HBC2JS_UPDATE_GOLDENS=1` (or `UPDATE_GOLDEN=1`, matching
`tests/support/golden.ts`'s existing convention) — HA-11.

## The reference policy (D14, §4)

`chooseReference(fixture, hbcVersion)` in `src/harness/reference-policy.ts`,
in order:

1. A matching Hermes VM exists (`findHermesVm`, `src/harness/hermes-vm.ts`,
   checking `$HERMES_VM_V<version>`, then `tools/hermes-vm/v<version>/bin/`,
   then `tools/hermesc/v<version>/`) → `"hermes-vm"`. The VM's own behaviour
   is the truth (D14), full stop — no caveat, regardless of whether the
   construct is independently known to diverge from spec/Node.
2. No VM, fixture is not a known-divergence construct → `"expected-txt"`, no
   caveat.
3. No VM, fixture *is* a known-divergence construct → `"expected-txt"` with a
   caveat, whether or not this exact version was itself measured — 96 and 98
   have no VM to measure with, and a construct known-divergent by name is
   assumed still divergent there rather than silently assumed fine.

`chooseReference` **throws** only for an HBC version outside
`KNOWN_VERSIONS` (`84, 89, 94, 96, 98, 99`) on a fixture that is *not* a
known-divergence construct — there the policy has no basis at all for
assuming `expected.txt` still matches Hermes, and refuses to guess (HA-06).

The four known Node-vs-Hermes divergences
(`18-closure-loop-let`, `20-let-const-tdz`, `42-rest-params`,
`49-arguments-object`) are `KNOWN_DIVERGENT_FIXTURES`, measured "diverges" at
84/89/94/96/98/99. `expected.txt` for these is Node's output by the documented
capture convention (`tests/fixtures/README.md`) and is *not* regenerated: the
original `vNN.hbc` under the v94/v96/v98/v99 VMs prints identical text at all
four versions, differing from Node only in genuine Hermes semantics —
`for (let ...)` shares one binding across iterations (18), no TDZ
`ReferenceError` (20), non-strict `arguments` is not aliased to named
parameters (42, 49). Decompiled output (`--passes=none` and default) matches
the original under the same VM at every version, so the VM is the reference
(rule 1) and `expected.txt` only matters where no VM exists. Caveat: v98
`20-let-const-tdz` needs `--opcode-table=hbc98-late` (the probe reports
`E_LAYOUT_AMBIGUOUS`, a known v98 layout limitation, not a semantics issue).
`reference-policy.test.ts` runs the four on every available VM to keep this
table honest.

Two exclusion tables were added while proving the harness against the real
corpus (not in spec 06's original text — see "Deviations" below):

- `VM_LIMITATIONS` — `07-for-of-iterable`, `27-async-await-basic`,
  `28-async-await-error`, `29-promise-chaining`, `31-microtask-ordering` at
  v99: the source-built `tools/hermes-vm/v99/bin/hermes` throws inside its
  own `InternalBytecode.js` (`_makeAsyncIterator` is missing/broken in this
  particular build). Confirmed by direct invocation; falls back to
  `expected-txt` with a caveat rather than trusting a VM run that can't
  actually execute the construct.
- `NO_TRACE_REFERENCE` — `hermes-dec-sample`: its `source.js` does
  `window.onload = ...` unconditionally at top level, which the bare Hermes
  VM has no stub for at all (§3.2's mechanical limitation), while this
  harness's own Node sandbox does stub `window` — the two sides observe
  genuinely different environments for reasons that have nothing to do with
  a decompiler's correctness. `tools/equiv/selftest.mjs`'s own phase 3
  already excluded this fixture from the Hermes cross-check for the same
  reason; this makes that exclusion explicit and load-bearing.

## Adding a fixture

Fixture *creation* (source, licence, compiling with every hermesc) is
`tests/fixtures/README.md`'s job, unchanged by this milestone. Once a
fixture exists under `tests/fixtures/constructs/<name>/`, the harness picks
it up automatically — `runTier` discovers fixtures by walking the directory
tree, keyed on version and variant (`""`, `.min`, `.obf`). If it's one of the
four known-divergence constructs, or needs a version excluded from the Hermes
VM cross-check, add it to `reference-policy.ts`'s tables and say why, the
same way the existing entries do.

## Deviations from spec 06's literal text

- **No separate `hbc2js-equiv` binary.** This milestone's task boundary was
  explicit: add `hbc2js equiv`/`gate`/`sweep` as subcommands of the one
  `hbc2js` CLI (`src/cli.ts`, additive), not a second `package.json` `bin`
  entry. The effect spec 06 §1 wanted (the standalone wrapper script
  disappearing) is achieved either way.
- **`equiv normalise` takes two `.hbc` files, not two pre-dumped
  `hermesc -dump-bytecode` text files.** `src/harness/roundtrip.ts` never
  shells out to `hermesc -dump-bytecode`: both sides of every round-trip
  comparison are already ours (the original fixture and the
  recompiled-from-candidate file), decoded with `src/disasm`'s own
  parser, so normalising real dump *text* would be reimplementing a decoder
  spec 06 §6 itself says to import instead. `--json`/plain-text reporting
  and the similarity/first-divergence shape are unchanged.
- **The oracle ladder doesn't read `expected.txt`'s bytes.** Trace/fuzz
  compares the candidate live against the fixture's own `source.js` (which
  is exactly what `expected.txt` was captured from — see
  `tests/fixtures/README.md`'s own capture command). `chooseReference`'s
  `"expected-txt"` engine name describes *not* doing an additional
  Hermes-VM cross-check, not literally diffing that file's text.
- **`VM_LIMITATIONS` and `NO_TRACE_REFERENCE`** (above) are real findings
  from running the full gate identity check against genuinely-built VMs and
  a genuinely-idiosyncratic fixture — not anticipated by spec 06's text, but
  squarely inside D14/§3.2's own stated mechanical limits, handled the same
  way (fall back to `expected-txt`, with a caveat, never silently).
- **v96 has a working Hermes VM.** Spec 06 §3.1 states "96 and 98 have no
  VM"; `react-native@0.73.11`'s npm tarball (the same package
  `tools/get-hermesc.sh 96` already fetches for `hermesc`) turns out to also
  ship a working `hermes` interpreter, and this port's version-generic
  discovery order (`tools/hermesc/v<version>/hermes`, no hardcoded version
  list) picks it up without any special-casing. v98 genuinely has none.
- **Mutation kill-rate baseline is 270/318, not 273/318.** Re-measured
  against this port and today's fixture corpus (same 53-fixture/318-mutant
  size the PoC's 273 was measured against, but several fixtures' `source.js`
  have been edited since); adopted as this port's own HA-09 floor with the
  discrepancy documented inline in `tests/gate/harness/selftest.test.ts`,
  per spec 06 §6's own "re-derive rather than trusting the numbers" principle
  applied to the mutation baseline as well as the round-trip one.
- **`mutants()`'s `negate-condition` operator never fires.** `if (` ->
  `if (!(` inserts an unbalanced paren by construction, so it never passes
  `syntaxOk()` — a latent defect in the original `tools/equiv/src/mutate.mjs`,
  faithfully ported (not fixed) per the "behaviour-preserving" instruction.
  `tests/gate/harness/tiers.test.ts`'s mutation negative control uses
  `drop-statement` instead.
- **`tools/equiv/` is untouched**, marked deprecated (its README now points
  here) rather than deleted — per spec 06 §12's own instruction to keep it
  until the port is green and delete it in a separate, later commit.

## E2E tier 1: corpus round-trip ratchet
Real-app, end-to-end evidence at the bytecode level. `tools/e2e/roundtrip-corpus.ts`
takes every bundle it knows (the committed `tests/fixtures/bundles/**`, the
gitignored `tests/fixtures/local-corpus/**` via `MANIFEST.json`, plus any
`--bundle <name>=<path.hbc>`), `--split`s it into a per-module project tree
(`src/split`, in both modes: the default no-pass M4 shape and `passes: {}` —
the full spec 07 ladder), recompiles **each module file** with the **same
`hermesc` version as the bundle** (`-O -emit-binary`, one process per module,
`os.cpus()-1` worker threads), decodes both the original bundle and the
recompiled file with `src/disasm`, and compares them **one function at a
time** — a module is its factory function plus every nested function,
paired by name (`_fnNNN` is the split's name for original fn#NNN; with
passes on, `fn-naming` restores the bytecode's own name) and then by
position — using `src/harness/roundtrip.ts`'s `normaliseFunction`
(registers renamed by first use; cache slots, literal offsets, generated
names masked). One extra fold on top of that normalisation, specific to
splitting: opcode *width* variants (`GetByIdShort`/`GetById`/`GetByIdLong`,
`JmpLong`, `LoadConstStringLongIndex`, …) are treated as one opcode, because
a one-module file has a tiny string table and hermesc picks the short/long
form by string-id range — an artifact of splitting, not of decompilation.

**What it proves — and what it doesn't.** An `IDENTICAL` function means the
decompiled source compiles back to the same normalised bytecode: the
strongest *static* equivalence this project has, and the only one available
for real apps (no source, no trace reference — D16 C3/C5). `DIFFERENT` means
only that it does not round-trip byte-for-byte: the readability ladder's
shapes (`globalThis.console` for a bare `console`, `o.k = v` for an object
literal, hoisted `function` declarations for inline closures, the `let r0,
r1, …` prologue) all show up here as DIFFERENT while being behaviourally
fine. This tier is **not** a behaviour oracle — the trace/fuzz ladder
(`gate`) is. It is a ratchet: the number may only go up.

Verdicts per original function reachable from a module's factory:

| verdict | meaning | bucket |
|---|---|---|
| `IDENTICAL` | normalised texts equal | — |
| `DIFFERENT` | texts differ | `diff:<orig op>/<recompiled op>` at the first differing line, `diff:<op>(<operand class>)` when the opcode agrees (reg / string / imm / label / fn / …), `tree:unmatched-closure(...)` when the recompiled parent creates fewer closures |
| `RECOMPILE-ERROR` | hermesc rejected the module file | `hermesc:<error class>` (positions, names, numbers stripped) |
| `DECOMPILE-STUB` | the split wrote `emitModule`'s throwing stub for it (`W_FUNCTION_STUBBED`) | `stub:<error code>` |

Functions outside every Metro module (the global function, the Metro
prelude) are not measured; the report states "N of M in the bundle".

**Run it.**

```sh
node tools/e2e/roundtrip-corpus.ts --out /tmp/e2e            # every known bundle, both modes
node tools/e2e/roundtrip-corpus.ts --only rn-template-0.72 --passes on --limit 50 --out /tmp/e2e
node tools/e2e/roundtrip-corpus.ts --bundle myapp=/path/index.android.bundle --only myapp --passes off --out /tmp/e2e
node tools/e2e/roundtrip-corpus.ts --only rn-template-0.72 --passes on --show 46:392 --out /tmp/e2e   # one module, one fn: verdicts + side-by-side normalised diff
```

Options: `--only <names>`, `--limit N` (first N modules), `--jobs N`,
`--passes on|off|both` (default both), `--out <dir>` (default
`$HBC2JS_E2E_OUT` or `<tmpdir>/hbc2js-e2e-corpus`), `--hermesc-flags "<flags>"`
(default `-O`, what RN's release build and every fixture use). Output per
bundle: `<out>/<bundle>.json` (every function's verdict, both modes),
`<out>/<bundle>.md` (totals, % IDENTICAL, top-15 buckets with one example
each), and the split trees under `<out>/split/<bundle>/<mode>/` for
`--show`. **Nothing bundle-derived ever goes into the repo**: numbers and
bucket names only, in `docs/e2e/RESULTS.md`. Runtime is dominated by the
passes-on split (see RESULTS.md).

**Ratchet.** `docs/e2e/roundtrip-baseline.json` records `functions`,
`identical` and `identicalPct` per `<committed bundle>|<mode>` — numbers
only. `tests/sweep/e2e/roundtrip-ratchet.test.ts` (sweep tier,
`npm run test:sweep`) re-measures every baselined entry whose bundle is
present and **fails on any drop** in `identicalPct`; a rise is printed, not
asserted. To move the ratchet up: run the tool on the committed bundles,
copy the new `identical`/`identicalPct` into the baseline, commit both with
the change that earned it. Bundles absent locally (`expensify-app-0.86.0`
until its `fetch.sh` has been run) are reported as diagnostics, never as a
pass. Local-corpus and other proprietary bundles are never baselined.

**Do not "fix" the ratchet by fixing the harness.** A bucket that is an
artifact of splitting (like the width fold above) may be folded here, with
a gate test in `tests/gate/tools/e2e-roundtrip.test.ts`; a bucket that is
the decompiler's own shape gets a `docs/BUGS.md` row ("found by E2E tier 1,
N functions in <bundle>") and is fixed in `src/`, where its fixture test
lives.

## Typecheck is part of the gate

`npm test` runs `npm run typecheck` before the gate tests (since 2026-08-31, consolidation item 29): CI's build-test jobs typecheck first. `npm run test:gate` alone is the tests without typecheck.

## App metrics
`tools/app-metrics.mjs` decompiles a whole real RN app bundle end to end —
default `tests/fixtures/bundles/rn-template-0.72/index.android.hbc`, any
other path as an argument — the way a user actually invokes `hbc2js`
(`--lenient-env`, every M5 pass on), and scores it. Unlike
`tools/passes-metrics.mjs` (a small per-construct corpus, one pass on/off at
a time) this runs once on one large bundle, so a regression or improvement
in real decompile behaviour is visible per commit, not just on the
synthetic corpus.

```
node tools/app-metrics.mjs [bundle.hbc] [--json] [--split]
```

Columns (markdown table, or the same data as JSON with `--json`):

| column | meaning |
| --- | --- |
| decompile | OK/FAILED + wall time; a `--lenient-env` refusal or crash is a *reported* metric, not a thrown error (see the script's SCOPE GUARD) |
| total functions | `result.module.functions.length` |
| stubbed (isolation) | count + % of functions that fell back to a throwing stub (`decompileDiagnostics`, per-function isolation) |
| unresolved-env markers | `W_ENV_UNRESOLVED` diagnostic count (sites `--lenient-env` couldn't resolve statically). `W_` is the per-site warning under `--lenient-env`; without it the same sites make the CLI refuse with the error `E_ENV_UNRESOLVED`, which prints the exact re-run line |
| output bytes / lines | size of the emitted JS |
| node --check | whether the emitted JS is syntactically valid |
| `rN` / `Reflect.apply(` / `_fnN` / `__hbc_` per 1k lines | readability signal: surviving register names, `Reflect.apply` call shape, anonymous function names, and runtime-helper call sites — lower is more readable, same textual-occurrence convention as `tools/passes-metrics.mjs` |
| split: modules / library-custom-unknown / % by weight | with `--split`, also runs `splitProject()` + `runDeps({ offline: true })` and reports the module count and D17i classification split (best-effort: skipped, not failed, if either throws) |

Round-trip/tier-1 "% IDENTICAL" data is intentionally not included here: it
needs a matching `hermesc` recompile (`tools/get-hermesc.sh`), which is not
cheap in this script's context — see `tools/e2e/` and the "E2E tier 1"
section above for that ratchet instead.

Metric values are report-only (no exact-output assertions). CI
(`.github/workflows/ci.yml`'s `app-metrics` job, ubuntu-only) runs the same
command on every push/PR, writes the markdown table to
`$GITHUB_STEP_SUMMARY`, and uploads the JSON as a build artifact; the job
fails only if the tool itself crashes, never on a metric value.
`tests/gate/tools/app-metrics.test.ts` is the structural regression test —
it asserts the script still runs against today's `decompile()`/
`splitProject()`/`runDeps()` APIs and produces a well-shaped report, not
any particular metric value.

## Test suite performance

Cost is dominated by repeated heavy work (re-exporting the same bundle, serial
child-process spawns), not by assertions. What is shared or overlapped:

- **Export CLI cache** (`tests/gate/export/support.ts` `exportTo`): a successful
  `hbc2js export` is stored under `<tmpdir>/hbc2js-test-export-cache-v1/<key>`,
  key = sha1(bundle bytes, CLI args, path+CONTENT of every file in `src/` and
  `third_party/`, `package-lock.json`; content, not size+mtime, so a same-size
  edit or a touched-back mtime can never serve a stale tree. ~5.7 MB hashed once per process). Every call gets its own fresh *copy* of
  the cached tree (tests may still mutate/build in it); the output path in
  stdout/stderr is stored as a token and re-substituted. Non-zero exits are
  never cached. Args whose value is the CLI default (`--substitute safe`,
  `--tier passes`) are dropped from the key. A cold export is single-flight
  (`tests/gate/export/export-cache.ts`): the first process takes
  `<key>.lock` (atomic mkdir + owner pid; a dead pid's lock is reclaimed), the
  others wait and copy its entry, so a gate exports each (bundle, args, src)
  once. The export child gets an explicit timeout, the bundle's expected quiet
  time x `HBC2JS_TIME_SCALE` x max(1, load/cores), clamped to 180 s..30 min,
  instead of the preload's blanket 180 s default (findings row 7: a cold
  rn-template export took ~600 s at load ~200 and was SIGKILLed); when it
  fires the error names the bundle, elapsed ms and budget. Callers check
  `run.status` (`assertExported`) before reading the tree. Note the per-test
  `--test-timeout` (10 min) still bounds a test that needs several cold
  exports. `HBC2JS_EXPORT_CACHE_DIR` points the cache elsewhere (an empty dir
  forces the cold path). Clear: `rm -rf "$TMPDIR/hbc2js-test-export-cache-v1"`
  (`os.tmpdir()` on Linux). Invalidation is automatic on any `src/` edit.
- **Decompile/split cache** (`tests/support/decompiled.ts`): pre-existing; same
  invalidation scheme, `hbc2js-test-decompile-cache-v1`.
  Single-flight since 2026-12-14: the first process to miss a key holds
  `<key>.lock` (its pid) and the others wait for its entry; a dead holder's
  lock is broken. `cachedDecompile` drops a plain `moduleName` from the key
  (it only names the module in the header comment) and substitutes it back,
  so the default-options construct-corpus decompile is computed once per run
  and shared by emit T1, pipeline strictEnv, if-chain, template-literal and
  the `tools/passes-metrics.mjs` "after" halves (`useSharedDecompile`). The
  whole-bundle rn-template decompiles in babel-async, async/yield-recovery,
  env-slot-order, trace-stmt-scan and dep-site-comments go through it too.
  Not cached on purpose: timing tests (pipeline-speed, and render-module-batch,
  whose bound is relative to its own split time),
  tests asserting side effects of the decompile itself (scoped-check), and
  tool wrappers that read their own bytes (`measureApp`, `measure*Bundle`).
- **hermes-dec oracle diff** (`tests/gate/oracle/disasm/hermes-dec.test.ts`):
  438 subtests run with `concurrency: 8` over an async oracle spawn
  (`runOracleAsync`); each uses its own output file.
- **emit T1**: the per-binary `node --check` runs in a pool of 6 async children.
- **Round 2.** `tests/gate/parse/fuzz.test.ts` records the xorshift stream's
  start state per binary (a mutate-only pass), then fuzzes binaries on up to 8
  worker threads (`tests/support/fuzz-worker.ts`): identical mutants, one
  `test()`. `llm-readability/name-batch.test.ts` computes `computeSrcScope`
  once per process and starts its CLI child at module load so it overlaps the
  in-process test. `cli/render-module.test.ts` launches its three independent
  rn-template CLI runs together at module load (async spawn) and each test
  awaits its own. Pattern for more: start independent child processes eagerly,
  await them in the owning test; never share mutable state between tests.
  Spot-check when touching the caches: warm the cache, revert a `src/` fix,
  the owning test must go red (verified for substitute.ts boundary guard,
  manifest.ts counts, registry.ts instrument ring buffer).
- Not worth splitting: `decompile/parallel.test.ts` (the cost is the
  real worker-thread decompile it exists to test), `passes/jsx-recover` and
  `passes/env-slot-order` (one ~7 s test each; the rest is import time under load).

Invariants: no test is skipped, weakened or moved; test counts are unchanged;
caches are keyed by inputs so a stale hit needs both an input change and an
identical key. Never cache a result that depends on the output path or cwd
without tokenising it. Timings on a shared box are only comparable at similar
`uptime` load averages.

## Concurrent e2e runs (Playwright)
`cd ui && npm run e2e` is isolated per run: `ui/e2e/run.mjs` picks two free
loopback ports (`ui/e2e/select.mjs`, bind port 0) and a unique `mkdtemp`
fixture root, passes them to `prepare-fixture.mjs` and the Playwright config,
and deletes the root afterwards. Several worktrees can gate at once. Overrides
still work: `HBC2JS_E2E_PORT_BASE` (API port; preview = base+1; refused if
busy, a stranger's server is never reused) and `HBC2JS_E2E_ROOT` (kept, not
deleted). Under heavy concurrent load a spec can still time out on CPU
starvation; that is a timing flake, not a collision. Gate test:
`tests/gate/ui/e2e-select.test.ts`.

## Dev speed: hang guards, worktrees, test runner

- **Hang guards.** Every `node --test` entry (`npm test`, `tools/run-tests.mjs`, the `test:*` scripts) runs with `--test-timeout=600000` and the test preload (`--import ./tools/test/preload.mjs`; the old name `tools/test/default-timeouts.mjs` re-exports it). The preload gives every `execFileSync`/`spawnSync`/`execSync` without an explicit `timeout` a default of 180 s (`HBC2JS_SYNC_CHILD_TIMEOUT_MS`, 0 disables) and `SIGKILL`, so a wedged child (a hermesc blocked on stdin once cost a gate 43 minutes) fails one test quickly. When that injected default fires the call throws `ChildTimeoutError` (`code: "ERR_HBC2JS_CHILD_TIMEOUT"`, the `ETIMEDOUT` as `cause`) instead of `spawnSync`'s silent `{status: null, signal: "SIGKILL"}`, and appends `{file, path, cmd, timeoutMs, elapsedMs}` to `$HBC2JS_RUN_DIR/child-timeouts.jsonl`, naming the exact test that was running (an `AsyncLocalStorage` set around every test body). Explicit timeouts keep the plain node behaviour. Guarded by `tests/gate/tooling/child-timeouts.test.ts`. Slowest legitimate test file under load is about 200 s.
- **New worktree.** `tools/wt-new.sh <name> [base]` creates `~/hbc2js/wt/<name>` on a new branch and symlinks every gitignored input present in the main checkout (derived from `git status --ignored`: `node_modules`, `ui/node_modules`, `tools/hermesc`, `tools/hermes-vm`, gitignored fixture bundles). `dist/`, `local/` and `ui/test-results/` are deliberately not linked. `tools/wt-check.sh` reports (exit 1) any that are missing in the current worktree.
- **Any worktree, automatically.** A plain `git worktree add` (by a person or an agent) gets the same links through the `post-checkout` hook in `tools/git-hooks/`, which runs `tools/wt-link.sh` on a brand-new worktree only (git passes an all-zero previous HEAD then; ordinary checkouts are untouched and the hook never fails a checkout). Enable it once per clone with `git config core.hooksPath "$(git rev-parse --show-toplevel)/tools/git-hooks"` from the main checkout, as an absolute path so it also covers worktrees of branches older than the hook. `tools/wt-link.sh [dir]` can also be run by hand; it is idempotent.
- **Profile.** `node --test --test-reporter=./tools/test/durations-reporter.mjs` writes per-file wall times to `$HBC2JS_DURATIONS_OUT`.

### Test runner (`tools/run-tests.mjs`): rerun, admission, budgets, findings, affected

`npm test` and `npm test -- <paths>` both go through `tools/run-tests.mjs` (spec-test-speed §3.6). Its final block, `run-tests: REAL FAILURES N · load-flaky M · perf-skipped-under-load K · admission waited S s · ŝ max X (calib …) · top RSS …` followed by one line per failure and `report: <state>/gate-reports/<sha>-<ts>-<pid>.json`, is the authoritative gate summary. The report holds `failures[]` (`verdict`: `real` | `load-flaky` | `rerun-passed-unexplained`, `rerunRatio`, `peakRssMB`), `rerun`, `admission`, `load`, `cores`, `slotsFile`, `slowdown` and `rss`.

- **State dir and slots file.** Every layer of the runner (L1 run dirs and gate reports, L2 `calib.json` and baselines, L4 admission records) uses one state dir, written `<state>` below: `$HBC2JS_STATE_DIR` if set, else `<git-common-dir>/hbc2js-state` (per clone, shared by its worktrees, invisible to `git status`), else `${XDG_STATE_HOME:-~/.local/state}/hbc2js` outside a git checkout (`stateDirFor` in `tools/test/state-dir.mjs`; the runner passes `HBC2JS_STATE_DIR` to its test processes so they agree). The governor's slots file has no default path: it is read only when `HBC2JS_SLOTS_FILE` is set explicitly, and without it load evidence and admission use the machine's own readings. Guarded by `tests/gate/tooling/state-dir.test.ts`.
- **Red means real: automatic rerun of timeout-only failures.** `tools/run-tests.mjs` (both `npm test` and `npm test -- <paths>`) attaches `tools/test/outcome-reporter.mjs` next to `spec`; it writes one JSON line per test outcome to `<state>/runs/<id>/<stage>/outcomes.jsonl` (`<state>` below; run dirs are pruned after 24 h unless their pid is alive, reports after 30 days). A failed top-level test is rerun only if every failing leaf under it is one of five structured classes: `runner-timeout` (node's `testTimeoutFailure`), `cancelled-by-timeout` (cancelled under a timed-out ancestor), `child-timeout` (`ERR_HBC2JS_CHILD_TIMEOUT` anywhere on the cause chain), `child-timeout-swallowed` (any error in a test with a `child-timeouts.jsonl` record on its path, e.g. an `ENOENT` after a killed export child), or `budget` (`ERR_HBC2JS_BUDGET`). Titles and message text are never consulted, so an assertion, hook failure, crash or anything else is never rerun. After all stages, up to `HBC2JS_RERUN_MAX` (5) such tests are rerun once, serially (`--test-concurrency=1`, one exact `--test-name-pattern` per title, `HBC2JS_RERUN=1`, at most `HBC2JS_RERUN_WALL_MS`, 20 min); more than that and none is rerun (`machine overloaded`). A passing rerun makes a test **load-flaky** only with load evidence: the failing stage's sampled load (stage start, every 10 s, stage end) exceeded the core count, using `busy_cores` from a fresh (< 10 min) `$HBC2JS_SLOTS_FILE` (a local scheduler's output; see below) when present, else max(load1, load5) from `os.loadavg()`; without it the test is `rerun-passed-unexplained` and counts as real (a deadlock, order-dependent state or a cross-file race also passes when rerun alone). The report records the rerun/first-run duration ratio. A rerun counts as passing only if it ran the same number of top-level tests with that title as the first run (duplicate titles from a loop are one group) and all of them passed, and every originally failing leaf ran again and passed (a subtest skipped on the rerun is not a pass); anything else (fails again, runs nothing, skips the leaf) is real. The outcomes file is read fail-closed: the reporter ends it with a `{"end":true,counts}` line, and an unparseable line, or a non-zero exit with no end line or with counts that differ from the rows read, adds a real `verdict-incomplete` failure (likewise for a rerun's own outcomes). A failing `{todo}` test is recorded as `todo-fail` and is never a failure (node exits 0 for it). Exit status is 0 iff there are no real failures. The final block (`run-tests: REAL FAILURES N · load-flaky M · …`, one line per failure, `report: <state>/gate-reports/<sha>-<ts>-<pid>.json`) is the authoritative gate summary: READY evidence is that block plus the report path, with load-flaky tests listed in the note; no manual rerun-alone is needed. `HBC2JS_RERUN=off` prints the verdict without rerunning. `HBC2JS_RUN_TESTS_FILES` (comma/newline list) replaces the gate globs for fixture runs. Logic in `tools/test/rerun-verdict.mjs`; tests `tests/gate/tooling/rerun-verdict.test.ts` (classifier) and `rerun-runner.test.ts` (end-to-end on fixtures in `tests/gate/tooling/fixtures/rerun/`).
- **Gate admission (spec-test-speed §3.6.4, L4).** Before the gate stage, `tools/run-tests.mjs` asks `tools/test/admit.mjs` whether the machine is overloaded, and waits (polling every 15 s, one `admission: waiting, busy …/8 cores, swap … pages/s, ŝ …, load5 …, N min` line a minute) while it is. Overloaded means busy cores (Σ non-idle fraction of `os.cpus()` tick deltas, averaged over up to 60 s; the first reading samples 3 s) above `min(10, 0.9 × cores)` on macOS or `0.9 × cores` on Linux while the calibration slowdown ŝ is > 1.5 (unknown until L2 lands, which counts as slow), **or** memory pressure ≥ warn, **or** swapping above `HBC2JS_ADMIT_SWAP_PAGES_S` (1,000 pages/s). loadavg and swap *used* never block; loadavg is only logged. The memory readers are `tools/test/mem.mjs` (macOS: `vm_stat`, `sysctl vm.swapusage`, `sysctl kern.memorystatus_vm_pressure_level`; Linux: `/proc/meminfo`, `/proc/vmstat` `pswpin`/`pswpout`, `/proc/pressure/memory` PSI; other platforms: admission off, logged). After `HBC2JS_ADMIT_MAX_WAIT` (15 min) the gate starts anyway with `--test-concurrency=L'`, `L' = max(2, min(L − ceil(busy − target), L_mem))` (target 8, or the governor's `target_busy_cores`), and records `admitted-under-load` with the reason (`cpu`, `memory`, or both). The rerun phase is admitted the same way at the stricter threshold (busy ≤ target or ŝ ≤ 1.5, swap < 1,000 pages/s, pressure normal; at most `HBC2JS_ADMIT_RERUN_MAX_WAIT`, 10 min). A fresh (< 10 min) slots file (`HBC2JS_SLOTS_FILE`) supplies `busy_cores`/`swap_pages_s` and its `mode`/`compute_launch_ok_now` are printed, never blocked on. While it runs, the gate publishes `<state>/admission/<pid>.json` (`{state: waiting|running, since, busyCores, swapPagesS, load5, ŝ, worktree, pid, procStart}`) for the governor; it is removed on exit, and a file whose pid is dead or whose `ps -o lstart` differs is stale. The report's `admission` block holds the config and both records, `load` holds the admission readings and a whole-run average, and the final line prints `admission waited N s`. `HBC2JS_ADMIT=off` disables it (the default when `CI` is set; `HBC2JS_ADMIT=on` forces). Tests: `tests/gate/tooling/mem-readers.test.ts` (recorded outputs in `fixtures/mem/`) and `admit.test.ts`.
- **Machine-wide worker tokens (spec-test-speed §3.6.3, L3).** Every `tools/run-tests.mjs` on the machine shares one pool of worker tokens, so concurrent gates, agents' `npm test -- <paths>` runs and reruns together never run more than `HBC2JS_POOL_TOTAL` test workers (default `min(8, cores)` on macOS, the 14 Dec benchmark's throughput peak; the core count on Linux). A token is a directory `<pool>/t<i>` made with `mkdir` (atomic on macOS and Linux; no flock, no daemon), holding `owner.json` `{pid, procStart, label, at}`; `<pool>` is `HBC2JS_POOL_DIR`, else `<state>/pool`. A token whose pid is dead, or alive with a different `ps -o lstart` (pid reuse), or that has no owner file after 10 s, is stale and is reaped under a `<slot>.reap` lock that re-checks first. The gate stage's light `node --test` takes between 2 and `min(L, total − heavy files' share)` tokens and runs with `--test-concurrency` equal to what it got (`L` is the admitted concurrency); typecheck, e2e and each rerun take one. A file with `// @test-pool heavy` in its first 2 KB runs as its own `node --test` process (output buffered and printed whole), holding one of at most 2 heavy slots (`<pool>/h<i>`, `HBC2JS_POOL_HEAVY` ≤ 2) plus one normal token. Acquisition is all-or-nothing and polls every `HBC2JS_POOL_POLL_MS` (500 ms), so nobody waits while holding; a run that cannot get tokens waits (one `pool: waiting for …: N/T held by pid …` line a minute), never fails, and the report records `pools` (`config`, `waitedS`, one entry per part) and `summary.poolWaitedS`; the final line adds `pool waited N s (T tokens)`. Tokens are released when each part exits and on process exit. Test processes get `HBC2JS_POOL=off`, so a runner nested inside a test (already inside a token) never waits on its parent. `HBC2JS_POOL=off` restores the single unpooled `node --test`. Tests: `tests/gate/tooling/pool.test.ts` (acquire/release, heavy sub-pool, stale recovery, waiting, 8 racing processes on 3 tokens) and `pool-runner.test.ts` (two concurrent runners at `HBC2JS_POOL_TOTAL=2`: at most 2 live workers, sampled from the fixtures' process lifetimes and the token dir).
- **Load-aware budgets and per-test RSS (spec-test-speed §3.6.2 / §3.6.6, L2).** `tools/run-tests.mjs` takes a calibration sample at start (`tools/test/calib.mjs`: sha256 over 8 MB, 2·10⁶ Map/object operations and a fresh 64 MB buffer touched page by page; median of 3) and a sampler child appends one every `HBC2JS_SAMPLE_MS` (20 s) to `<run>/slowdown.jsonl` as `{t, calibMs, ŝ, ŝMem, busyCores, swapPagesS, pressure, load1, load5, cores}`. `ŝ = min(HBC2JS_SLOWDOWN_CAP = 12, max(1, calibMs / calibQuiet, ŝ_mem))`, where `ŝ_mem` is `1/(1 − PSI some10/100)` on Linux with PSI and otherwise `1 + swap MB/s ÷ 10` (×2 at pressure warn, ×4 critical). `calibQuiet` is per host (`HBC2JS_HOST`, else `scutil --get LocalHostName` on macOS, else the short hostname) in `<state>/calib.json`, the 10th percentile of the last 200 samples; only quiet samples (busy cores ≤ the admission target, no memory overload) are added, so on a permanently busy Mac seed it once with `node tools/test/calib.mjs --reference` in a quiet window. Unseeded, ŝ is the memory term alone and the report says `calib: unseeded`. ŝ feeds admission's ŝ > 1.5 term. The preload (loaded into every node descendant through `NODE_OPTIONS`) gives each top-level test without its own `timeout` `T = clamp(3 × p95u × calibQuiet × ŝ_now, 60 s, HBC2JS_TEST_TIMEOUT_CEIL = 1800 s)` (600 s × ŝ without a baseline; `--test-timeout` is now the 1800 s ceiling) and each sync child the default `min(180 s × ŝ, 900 s)`; `HBC2JS_TEST_BUDGETS=off` restores 600 s / 180 s. Baselines are `<state>/baselines/<host>.json` in calibration units (ms ÷ the run's median calibMs; p95 of the last 10 per top-level test, per-file median units and p95 peak RSS), updated only from runs on a seeded host with max ŝ ≤ 2.0 that are not reruns or `HBC2JS_LOAD_ACCEPTANCE` runs. Each top-level test appends `{startMaxRssMB, maxRssMB, rssEndMB, timeoutMs}` (`process.resourceUsage().maxRSS`) to `rss.jsonl`, and node children spawned inside it (given `HBC2JS_TEST_FILE`/`HBC2JS_TEST_PATH`) append their own peak at exit; the report gains `slowdown`, `rss.top` (top 20 by own high-water + largest child), `summary.maxSlowdown`, `peakRssMB` on every failure, and `perfSkippedUnderLoad` (counted from `tooBusyForTiming`, which now skips at ŝ_now > 1.5; `HBC2JS_PERF_MAX_LOAD` keeps the old load1 rule). Time-bound claims use `startBudget(id)` / `budgetRatio(id, a, b)` from `tests/support/budget.ts` with committed units in `tests/perf/budgets.json` (`budgetMs = units × calibQuiet × max ŝ over the interval`, `ERR_HBC2JS_BUDGET`); `timeScale()` / `HBC2JS_TIME_SCALE` are deprecated and `tests/gate/tooling/budget-lint.test.ts` stops new users under `tests/gate`. Tests: `tests/gate/tooling/budgets.test.ts`, `budget-lint.test.ts`. Outside the runner on an unseeded host ŝ is unknowable, so an over-budget `startBudget` run is returned as `skipped` with the reason (and not thrown) only when the old load1 rule says the machine is busy; on a quiet machine it still fails.
- **Reference-ratio budgets (spec-test-speed §3.6.2, 2026-12-21).** *Problem:* an absolute budget (`units × calibQuiet × ŝ`) assumes the calibration kernel and the measured work slow down together. On hybrid laptops (P+E cores) and Linux they do not: the `harness-gate-tier` run took 307–339 s against a 138 s budget even pinned to P-cores, with ŝ reading 1.00. *Choice:* a budget with `"ratio"` and `"ref"` in `tests/perf/budgets.json` is judged by `checkRefRatio(id, {testMs, refMs})` (`tests/support/budget.ts`): **min(test runs) / median(reference samples) ≤ ratio**, the reference being a fixed deterministic kernel (`tools/test/ref-kernel.mjs`; it imports nothing from `src/`) timed in the same process INTERLEAVED with the measured work. Load noise only adds time, so the fastest test run is the least disturbed and the median ignores a reference sample a spike inflated. `"ref": "serial"` (P-1, `pipeline-work-p1-cpu`): kernel CPU ms in the test's thread, k = 3 test runs interleaved ref, test, ref, test, ref, test, ref (`interleave` / `interleaveStep`; T1's and T2's decompiles are the first two). `"ref": "pool"` (the tiers identity run, `harness-gate-tier`): too long to repeat, so ONE run with five pool samples (`bracketRun`: two before, one 90 s into the run in child processes, two after); a pool sample is the wall ms of 2 × width kernel children run `poolWidth()` wide, the same width the tier is given: `LB_CPUS` (an lb-sched job's booked cores, a quota no affinity call sees), else `availableParallelism()` (honours taskset), minus 1 (runTier's own `os.cpus()` default oversubscribed pinned jobs and overran their memory). Budgets are per OS (`{"default", "darwin"?, "linux"?}`, `ratioFor`) = 1.25 × the highest unmutated ratio across the measured hosts; the runs (host, core type, ratios) are in each `why`. A failure throws `BudgetError` (`ERR_HBC2JS_BUDGET`) and every run prints `ref-ratio: test min … ms of […], reference median … ms of […], ratio …, budget ratio …`. *What it catches:* these tests guard against big regressions, not benchmarks: a 2× slowdown of the measured section is caught reliably (P-1: every injected 2× run failed by ≥ 39% on the Mac and ≥ 53% on emu), 1.5× usually (P-1 on the Mac: 3 of 3, by only 2–17%), and 1.25× not at all (0 of 3). *Limits:* the kernel tracks the decompiler only within a CPU family (P-1 reads ~250 on Zen 2, ~205 on Alder Lake E-cores, ~173 on Raptor Lake P-cores), so the Linux budget is loosest on the fastest-ratio hosts; and the pool ratio depends on the width (tiers read ~250 at width 11, 2056–2653 at width 3), so the tiers budget only holds for the widths measured. The tiers job peaks at ~14.9 GB even at width 3. Absolute `units` budgets (`startBudget`) remain for `export-timeout-scale`; an entry has exactly one of `units` / `ratio` (`budget-lint.test.ts`). *Rejected:* (1) absolute time × ŝ, which is exactly what missed; (2) taskset pinning alone (`lb.submit --perf`); (3) max(ref before, ref after) of the first version, which a single slow reference sample made too lenient and which failed the dingo 2× proof by 1.0. Tests: `tests/gate/tooling/budgets.test.ts` T-ref-1..8.
- **Load-flaky findings (L5, spec-test-speed §3.6.5).** After the rerun step, `tools/run-tests.mjs` records one `kind=infra`, `source=gate-env`, `severity=low` row per load-flaky test (and per `rerun-passed-unexplained` test, which still counts as real) via `tools/test/findings-record.mjs`. Cluster signature: `infra:load-flaky:<file>:<sha1(top-level title)[0:10]>` (`infra:rerun-unexplained:…` for the unexplained outcome); `detail` JSON carries sha, runId, failure class, first/rerun durations and the load5 / busy cores / swap sample. Rows are written ONLY when `HBC2JS_FINDINGS_DB` is set (otherwise the final block says `findings: not recorded (HBC2JS_FINDINGS_DB unset)`; there is no per-worktree default), and a DB error is printed but never changes the exit status. A cluster with at least 3 open rows from at least 2 distinct commits in 14 days is chronic and is printed in the final block as `CHRONIC load-flaky: <signature> (n=…)`; `findings.mjs list|clusters` take `--kind infra --since <days>` and `clusters` prints the distinct-sha count for infra rows. Tests: `tests/gate/tooling/findings-record.test.ts`.
- **Affected tests.** `npm run test:affected [base] [--dry] [--fast]` maps changes vs `base` (default `main`, plus working tree and untracked files) to tests through the static import graph and path mentions in test files, plus name matches; it falls back to the full gate for `package.json`, tsconfig, `tools/run-tests.mjs`, `tools/test/`, `tests/support/`, CI files, or any changed file it cannot map (anywhere but `docs/` and root prose: src, tools, fixtures, `ui/`, deleted or renamed files), so an unmapped change never selects zero tests. The gate filter is derived from `tools/test/gate-globs.mjs`, the same list `npm test` runs (a test checks it against `tools/run-tests.mjs` and `package.json` `test:gate`). Because tests spawn the CLI, a `src/` change usually maps to most tests; `--fast` ignores path-mention edges into `src/` (less safe). Docs/tools/test-only changes map narrowly. It does not typecheck.
- **Affected-test edges (2026-12-14).** A path mention counts in its path-building forms too: string-literal segment runs (`join(root, "src", "cli.ts")`, `resolve(here, "..", "src", "x.ts")`) and relative literals (`new URL("../../src/cli.ts", import.meta.url)`, `"../src/cli.ts"` in an argv array), resolved both repo-relative and relative to the file; before this, 41 of the ~50 CLI-spawning tests had no `src/cli.ts` edge, and a `src/cli.ts` edit missed 24 tests (575 -> 599 selected). Imports through a *pure re-export facade* (a file whose code is only `export {…} from` / `export * from`) are name-level: `import { walk } from "./ast.ts"` depends on the facade's text plus the module that defines `walk`, not everything the facade re-exports. Default/namespace/side-effect/dynamic imports, a name the tool cannot resolve (an `export *` target with destructured exports, a missing name), or a facade with any local code keep the whole-module edge. A facade's re-exports all evaluate at load time, so a facade counts as pure only if no module behind it (transitively, through any import) has a top-level statement other than a declaration/import/export (an expression statement, `if`, a loop: a registry fill or global patch); otherwise it keeps whole-module edges. `LOCAL_EFFECTS` in `affected.mjs` lists the reviewed exceptions whose top-level code touches only module-local state (`src/passes/timing.ts`, `src/native/dex-code.ts`). `tests/gate/tooling/affected.test.ts` cross-checks 25 sampled src files against the old whole-module graph: a test may drop only if every path to the file runs through a facade. Path mentions that appear only inside comments of non-test source files (`src/**`, `tools/**`) create no edge (comments are blanked before mention scanning); mentions in string literals, import specifiers and test files, comments included, still do. Non-test helpers under `tests/` (e.g. `tests/gate/oracle/disasm/normalize.ts`) also link their data-file mentions, so a fixture they read selects every test that imports them. A mention of a directory (depth 2 or more, e.g. `join(root, "tests", "fixtures", "constructs")`, or `` `${root}/tests/fixtures/x/` ``) depends on every file under it; a shorter prefix of a longer path in the same segment run does not count. Template-literal paths such as `` `${root}/src/x.ts` `` count as mentions. Selection counts after these fixes (default mode): `src/passes/ast.ts` 466 -> 467, `src/emit/lower.ts` 512 -> 513 (`tests/agent/` was never selected before), `src/cli.ts` 67 -> 67, `tests/fixtures/constructs/01-if-else-chain/source.js` 4 -> 210, a `ui/src` file 1 -> 7.

