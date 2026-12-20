# Performance-sensitive tests: what's timed, and why it's trustworthy

This repo runs its test suite on shared, often-loaded boxes (a build node may host several fuzz
campaigns and gates at once, and a developer machine runs several
sessions at once). A handful of tests measure wall-clock or CPU time
as part of their real claim, and every one of them is a re-run risk: the
same assertion that catches a genuine O(n^2) regression can also fail
because the box was busy, with nothing wrong in the code. Six real failures
across two machines prompted this pass. This document records what each timing-sensitive test's *actual*
claim is, which of three mechanisms it uses, and the rule for adding a new
one.

## The mechanisms, in order of preference

1. **Counted invariant.** Reformulate the claim as something you count
   rather than time — an operation count, a tick count, an allocation
   count, an `assert.equal(x, 0)`. This is immune to load by construction:
   the count doesn't change because the box is busy. Preferred wherever
   the claim admits it.
2. **Remove the contention, don't detect it.** If several of this repo's
   OWN perf-heavy test files can run concurrently (they're separate
   processes under `node --test`'s file-level parallelism) and that
   concurrency is itself what corrupts a measurement, the most direct fix
   is to stop them competing at all: `withPerfLock()` in
   `tests/support/tiers.ts` is an advisory cross-process lock so only one
   locked timed region runs on the whole box at a time. This is additive to
   (3) below, not a replacement for it — see "in-run vs ambient contention".
3. **Tier-gate to a quiet box.** When the claim is irreducibly about time,
   skip (never fail) on a busy box, using the shared `tooBusyForTiming()`
   guard in `tests/support/tiers.ts` (1-min load average > 8, or fewer than
   4 cores) — the exact threshold `tests/gate/parallel/analysis-timing.test.ts`
   established first. A skip with a clear reason beats a flake; a test that
   skips so often it never runs is worthless, so each test below says how
   often it's expected to skip and where the claim still gets checked.
4. **Loosen the budget.** Last resort, only with a measured justification,
   never just to silence a flake — that removes the guard the budget exists
   for.

Every remaining timing assertion prints the 1-min load average
(`loadTag()` from `tests/support/tiers.ts`) next to its measurement, pass or
fail, so a red run is triageable without re-running anything — the same
practice `tests/sweep/decompile/peak-memory-budget.test.ts` already uses
for its RSS budget.

## In-run vs ambient contention (read this before touching pipeline-speed.test.ts)

The 1-minute load average is a lagging, whole-box, 60-second rolling
window. It is the right signal for "this box is generally busy right now,"
but a first pass at this file (which kept the P-1 ratio unconditional,
reasoning that two same-process measurements moments apart cancel common-
mode contention) missed two things it does not cover:

- **`node --test`'s own file-level parallelism.** Several perf-heavy test
  files, each its own OS process, can start within the same invocation and
  compete for the same handful of cores for their own multi-second
  lifetimes. This can be severe even when the 1-min load average reads a
  merely-elevated single digit: a reported run showed the P-1
  ratio failing at 1-min load 9.2 running three perf files together, while
  the SAME test passed 5/5 at load 10.55 run alone — the load number barely
  moved, but the contention this process actually experienced disappeared
  entirely.
- **Ordinary ambient contention from ANY concurrently-heavy process**,
  `node --test` sibling or not (this repo's own investigation happened on a
  loaded machine shared with several unrelated sessions). Two
  memory/cache-heavy processes slow each other down via shared L3-cache/
  memory-bandwidth contention even with zero preemption — the CPU is
  running the whole time, it is just doing more cache-miss work per
  instruction, which is real extra CPU-ms, not wall-clock wait. A ratio
  test whose two arms have very different durations (P-1's `off` ~600ms vs
  `on` ~9s) is exposed further: a contention burst is far more likely to
  land inside the long arm than the short one, biasing the ratio up with no
  code regression at all.

A **per-process self-referential signal was tried and rejected** as a
detector for either case: `process.cpuUsage()` is `getrusage(RUSAGE_SELF)`,
which sums CPU time across every thread in the process, including V8's own
background GC and JIT-compilation threads — not just the thread that
called `decompile()`. Measured on a macOS machine, a single-threaded synchronous
`decompile()` call routinely reported `cpuMs > wallMs` ("efficiency"
1.4-1.7) with zero sibling contention, simply because those background
threads are real concurrent work happening inside the same process. A
bounded retry built on that signal reported every attempt "clean" and
provided zero actual protection — worse than doing nothing, because it
looks like a fix while catching nothing. A genuine per-process contention
signal would need something outside `process.cpuUsage()` entirely (e.g. a
canary worker thread ticking a shared counter, calibrated against a
known-idle baseline); nobody has built that here, and it was not attempted
given the scope of this pass.

**What's landed instead:** `withPerfLock()` removes the first case (this
repo's own sibling perf files) by construction — two locked regions
literally cannot run at the same time, no detection needed. Reproducing the
reported three-file run 5 times with the lock in place still failed twice
(ratio 12.0-12.8x against a 12x budget, at 1-min load 11-14): the lock
measurably reduced the overshoot (13.3-13.4x unlocked vs 12.0-12.8x locked,
same repro) but did not fully close the gap, because the second case
(ambient contention from anything else on the box) is still real and still
biases a duration-asymmetric ratio. The backstop for that is the same
`tooBusyForTiming()` skip used everywhere else in this file — reused, not
reinvented. Making the ratio itself fully immune to this would mean
instrumenting the pass pipeline's own operation/allocation counts so the
"12x" claim is counted rather than timed at all. That work is now done: see
"Counted-work gate" below.

## Counted-work gate (2026-12-14)

`tests/gate/passes/pipeline-work.test.ts` decompiles rn-template (full
pipeline, stage A + B) once and compares deterministic framework work counters
(`src/util/work-counters.ts`: driver rounds and match calls per stage, per-pass
rounds/matches, whole-function memo misses, parse-guard calls/bytes, printer
statement misses) with `tests/golden/pass-work-baseline.json`. The counted tests (T1-T6)
use no clock, no tier skip, no `timeScale()`: the verdict is the same on a busy Mac,
deb and CI. A counter may fall freely, may rise up to 10% (tolerance), and
fails beyond that; a counter present in the run but not in the pin also fails
("unpinned: run the regen"). A failure names each offending key as
`old -> new (xratio)` and the top per-pass movers.

Regen: `HBC2JS_UPDATE_WORK_BASELINE=1 node --test tests/gate/passes/pipeline-work.test.ts`
(separate from `HBC2JS_UPDATE_GOLDENS`). Falls and new keys are written
freely; any rise needs `HBC2JS_WORK_REPIN_REASON="<pass and cause>"` and is
recorded in the file's `history`, except a total's rise covered by newly added
passes' own work x 1.10. Each per-pass entry records its stage (`A` tree
driver, `B` AST driver); a total is explained only by new passes of the same
stage, on its own field and its own budget (`aMatchCalls`/`aSiteRounds` by
stage-A matches/rounds, `bMatchCalls`/`bSiteRounds`/`bStmtVisits` by stage-B
matches/rounds/visits), so a pass's work never covers two totals. A pinned key
the run no longer produces fails ("vanished") unless its pass is in
`EXPECTED_ABSENT_ON_HBC94` (version-gated rungs); a regen that drops a key
needs the reason too and writes a `drop` history row. The 10% tolerance is the
constant `TOLERANCE` in `tests/support/work-baseline.ts`; the test asserts the
pinned copy equals it. Review policy is the golden policy: additions/falls ride
along, a rise re-pin is reviewed (the reason must name the pass and cause).

The counters are module state, test-read only, never consulted by a decision
(precedent: `timing.ts`). Rung-internal scans are deliberately not counted
(no rung imports the counter module, D12a). `bStmtVisits` is the
`W_PASS_BUDGET` charge (list size per round), so it is quadratic in applied
sites by definition; each pass's share is `byPass.<name>.visits`.
The T4 synthetic test (`pipeline-speed.test.ts`) doubles K and asserts, for
fn-naming, `bStmtVisits` and `bMatchCalls` <= 2.5x; for expr-rebuild
`bMatchCalls`, `bSiteRounds` and `coldRegisterUsesLen` <= 2.5x and
`bStmtVisits` <= 4.5x ("quadratic, never cubic"; measured 4.0x). Scans inside
a rung (the B in the historical O(K^2*B) bug) are not counted; only the timed
synthetic in `pipeline-speed.test.ts` guards them.
`coldRegisterUses`/`coldRegisterUsesLen` count `registerUsesMemo` misses per
statement LIST (not per function) and the summed length of those lists.
`printStmtMisses` counts misses inside a memoised print only: statements
printed solely through `printProgram` (which clears its memo) are not counted,
and a parent miss also counts each nested child miss. Both are fine for a
ratchet.
`decompileTree` is stage A only, so the counters come from `decompile`; the
part-2 output-hash pin moved into the same file.

## Per-test table

| Test | Real claim | Mechanism | Notes |
|---|---|---|---|
| `tests/ui-server/search-perf.test.ts` "keeps answering other routes while a search is in flight" | The ui-server's single thread doesn't block for the whole duration of a bundle-wide search. | **Counted.** A `setInterval(5ms)` ticks while the probe request is awaited; `ticks > 0` can only hold if the search yielded the event loop, regardless of how loaded the box is. Replaced a hard `ms < 200` bound (failed at 261ms under machine load 280). The `ms` value is now a diagnostic only. |  |
| same file, "GET /api/template-injections answers off the critical path" | Same claim, for the injection-scan route. | **Counted**, same tick mechanism, only enforced when the scan is still in flight (`!done`) — otherwise there's nothing to prove blocking against. | |
| `tests/gate/passes/pipeline-work.test.ts` "P-1: passes-on ... absolute CPU budget (ratio printed...)" | passes-on finishes in a sane absolute amount of CPU. | **Locked AND tier-gated.** Since 2026-12-14 the 12x ratio is only printed (`t.diagnostic`, min-of-2 per arm) and the superlinear-term claim is the counted gate above; only the absolute budget is asserted. Whole test skipped via `{ skip: tooBusyForTiming() }`. Its two passes-on samples are the counted gate's own decompiles (the pinned run in T1 and T2's fresh run, each taken under `withPerfLock()`; min of the two), plus two passes-off samples under the lock (~1.3 s) for the printed ratio, so P-1 adds ~1.3 s instead of the former off,on,off,on cycle (~20 s). Originally shipped with (a) unconditional and (b) tier-gated, on the theory that a same-process back-to-back ratio cancels common-mode contention; a reported run refuted that ((a) failed at 1-min load 9.2 running three perf files together). See "in-run vs ambient contention" above for the full history, including the rejected per-process CPU/wall signal. | Expect this whole test to skip whenever 1-min load > 8 — on a build node inside a full parallel gate that is common. The lock is still worth keeping: it measurably reduces the overshoot when load happens to read just under 8 while a sibling perf file is mid-burst (a case the load gate alone cannot see). Runs and passes on every quiet/solo run; verified directly at 1-min load 7.28-7.61. |
| `tests/sweep/passes/pipeline-speed.test.ts` (4 bundle variants) | Same claim, sweep-tier companion (`HBC2JS_TIER=sweep`). | Same locked-and-tier-gated shape, checked once via `t.skip()` (node:test's static `skip` option can't see `requireSweep`'s own tier check first) rather than per-assertion. | Verified passing on a quiet build node (load 0.75, all 4 variants, ~76s) and skipping cleanly on a loaded box. |
| `tests/gate/passes/pipeline-speed.test.ts` "600 module factories... finishes in linear time" | Absolute CPU-ms budget pinning a specific historical O(K^2) fix. | **Unchanged, timing** — cheap (tens of ms), not reported failing. Load printed in the message. | If it starts flaking, it's a much smaller ask to lock/tier-gate than P-1 was. |
| same file, "5,000 fold candidates... fixed CPU budget" | Absolute CPU-ms budget, same history. | **Locked** (multi-second, a genuine sibling to P-1) but NOT tier-gated — its own comment already documents a measured 15s budget with headroom over an observed 9.3s-under-contention reading, so the existing slack absorbs what the lock doesn't. | |
| `tests/gate/passes/expr-rebuild-perf.test.ts` "per-site cost scales close to linearly", "expressionOnlyCheck's read-before-def half costs a fraction...", "classify layer costs the same per site...", "classifySite's scan... costs a fraction..." | Self-calibrating ratios: numerator and denominator measured back-to-back in the same process on the same list, so common-mode contention cancels by construction. | **Locked, unconditional otherwise.** Not reported failing even at load ~20-25; `withPerfLock()` added defensively since these are P-1's own siblings, at essentially no cost (a quiet box never waits). Load printed in each message. | |
| same file, "writer and checker cost less than the whole-list rebuild-and-compare" | Same self-calibrating-ratio shape, plus `bestOf(5)` (best-of-N) on top. | **Locked AND tier-gated.** Already had the strongest available mitigation and still failed at load 190 — the file's own `bestOf` doc comment already flags this class of failure as "not enough". `withPerfLock()` added on top (helps the moderate-load case); the ambient-load skip stays as the backstop for load 190-scale whole-box chaos the lock cannot reach. Reformulating further would mean instrumenting allocation/copy counts inside `expr-rebuild/rewrite.ts`/`check.ts` themselves, which this test-only pass does not do. | Skips whenever 1-min load > 8; still runs on every quiet/solo run and is the direct proof for `docs/BUGS.md`'s superlinear-pass row part 4. |
| same file, "classifying every site... grows near-linearly" | Per-site classify cost doesn't grow with N. | **Locked AND tier-gated.** `small`/`large` here are two *independent* `bestOf` measurements, not a single back-to-back pair, so a pause landing in just one of them isn't cancelled the way the ratio tests above are — flaked on a build node at load 52 despite `bestOf(RATIO_REPS)`. | Same threshold, same reasoning as above. |

## Rule for a new performance assertion

1. Ask first whether the claim can be a count (ticks, applied-site count,
   `assert.equal(..., 0)`, a complexity-shape check on N vs 2N/4N). If yes,
   do that — it's immune to load and it's usually a stronger, more direct
   proof of the property than a stopwatch is.
2. If it's genuinely about time, prefer a *self-calibrating ratio*:
   numerator and denominator measured back-to-back in the same process on
   the same input, so common-mode contention cancels. An absolute budget or
   a ratio between two independently-measured runs is much more load-fragile
   — treat those as needing a tier gate from the start. **Do not assume a
   self-calibrating ratio is unconditional just because the theory says
   common-mode contention cancels** — verify it by actually running the new
   test alongside this file's other perf tests a handful of times, not just
   alone; see "in-run vs ambient contention" above for why "alone" can
   silently hide the exact failure mode that matters.
3. If the new test is heavy (multi-second) and lives next to this repo's
   other perf-heavy tests, wrap its timed region in `withPerfLock()` from
   `tests/support/tiers.ts` — cheap on a quiet box (one lock/unlock), and it
   directly removes contention from `node --test`'s own file-level
   parallelism rather than hoping a ratio cancels it.
4. If a timing assertion still cannot be made load-tolerant by (1)-(3), gate
   it with `tooBusyForTiming()` from `tests/support/tiers.ts` — reuse that
   one threshold, don't invent a new one. Do NOT build a per-process
   "am I being preempted" signal on `process.cpuUsage()` — it's already
   been tried here and shown not to work (see above).
5. Print `loadTag()` next to every timing assertion's message, whether it
   passes, fails, or the surrounding test skips.
6. Never raise a budget, and never widen a ratio bound, solely because a run
   under load failed — that's the thing the flake is protecting. A genuine
   budget change needs a measured justification recorded in the test's own
   comment, the same way the existing budgets in this file cite specific
   measured numbers and dates.

## Gate deflake (load-dependent failures under the full parallel gate)

Three tests passed alone but failed intermittently in `npm test` (`node --test`, one process per file, all files at once):

- **Playwright smoke (`tests/gate/ui/e2e-smoke.test.ts`)** spawned the whole 82-spec run inside the parallel batch (~1 min alone, 90-240 s and failing under load). `npm test` / `npm run test:gate` now set `HBC2JS_E2E_DEFER=1` for the parallel batch (the test skips with that reason) and then run `node --test tests/gate/ui/e2e-smoke.test.ts` as a serial stage afterwards, alone on the box. Still in the gate: a red spec fails `npm test`. Running the file directly (no env var) runs the suite inline.
- **`routes.test.ts` segregation settle waits** polled 200 x 20 ms (4 s) for a worker-thread compute; under load that is load, not a hang. Now a 120 s deadline (the loop still exits the instant the compute settles; a genuine hang still fails).
- **`tiers.test.ts` identity run 120 s wall budget** measured 67 s alone vs 165 s under the gate: contention. The wall assertion now follows mechanism 3 (`tooBusyForTiming()`: logged, not enforced, on a busy box); DIVERGENT/ERROR correctness assertions are unconditional.

## Load sampling over the measured interval (2026-11)

Both `tiers.test.ts` (120 s identity budget) and `routes.test.ts` (segregation
warm-up) still failed in full gates at 1-min load 40-85 on 10 cores. The 1-min
average lags bursts and is a single end-of-test sample, so a long test can be
judged "quiet" by a stale reading. `tests/support/tiers.ts` now has
`startLoadMonitor()` (samples `loadavg()[0]` at start, every 2 s, and at stop;
`stop()` returns the peak) and `tooBusyForTiming(minCores, maxLoad, peak)`
takes the max of the peak and the current reading. The tiers test logs
`gate identity load: peak X, busy=...` every run so a miss is diagnosable.
Threshold stays an absolute 1-min load of 8; override with
`HBC2JS_PERF_MAX_LOAD` (proves an assertion is live on a box that is never
quiet). `HBC2JS_PERF_INJECT_MS` adds fake elapsed ms to the tiers run for a
manual red check (`HBC2JS_PERF_MAX_LOAD=100000 HBC2JS_PERF_INJECT_MS=100000`
must fail).

The segregation warm-up test is now a state claim: it waits up to 60 s x
`HBC2JS_TIME_SCALE` for `segregationCached()` (load only delays it) and the
"<1000 ms warmed answer" bound is enforced only when not busy.

## Per-pass timing: `HBC2JS_PASS_TIMING=1` (2026-11-30)

Finding *which* pass got slower is the first step of any pipeline perf
regression. `HBC2JS_PASS_TIMING=1` makes both pass drivers (`src/passes/driver.ts`
for stage A, `applyAstPasses` in `src/passes/ast.ts` for the AST rungs) charge
each pass's per-function work -- match + rewrite + check, plus the round-trip /
whole-function parse that pass triggered -- to that pass, and print a table to
stderr when the process (or render worker) exits:

```
HBC2JS_PASS_TIMING=1 node src/cli.ts decompile <bundle.hbc> > /dev/null
[pass-timing pid 123] passes 9105 ms of 12890 ms thread CPU
      2487 ms     4272 fns  expr-rebuild
      ...
```

The unit is the calling thread's CPU time (`process.threadCpuUsage`), not
wall time: on a host at load 50-100 wall time inflated 3-5x and swamped a 30 %
regression, CPU time much less. Still compare two trees back to back and take
the median of 3. Off (the default) it costs one boolean test per pass per
function, and output is byte-identical either way
(`tests/gate/passes/pass-timing.test.ts`). Under `export` each render worker
prints its own table; `HBC2JS_WORKERS=1` keeps it to one. The lazily
built module-level analyses behind `ctx.module` (`src/analysis/this-free.ts`,
`src/analysis/babel-async.ts`, via `src/passes/tree.ts`) report as
`analysis:this-free` / `analysis:babel-async`; they run inside the pass that
first asks, so their time is also in that pass's row.

2026-12-14 (perffix/perffix2): closure-naming's per-candidate mention walk and
`namesIn` copies, switch-chain's per-statement `identUses`, reg-split's per-name
use walk and globalthis-dead-store's double `JSON.stringify` were each replaced
with memoised per-body answers; byte-identical (cc94b1ae, 0a4ae5f0, 5562cb01,
0b356ca6, df349ed8).

What it found on 2026-11-30 (rn-template, main 5f517ae0 vs 26c0b89, ~+38 %
CPU): `switch-chain` asking `identUses(fnBody, name)` (a whole-function walk)
for every `if` test operand of every list -> memoised per body;
`web-dead-store` building frame-wide use counts for every function before
looking for a single effect-free store -> built on first need; `parses` (print +
`vm.Script`) asked twice about the same list by a checker and the driver's
whole-function guard -> memoised by list identity, as is
`parsesInContextOf`'s per-`before` context; `reg-split`'s `pathReaches`
walking the whole function from the top for every (def, use) pair -> skips
subtrees that cannot change the flag (`quietSubtrees`). All byte-identical on
rn-template and react-navigation-example.

`reg-split`'s checker (`check.ts`, obligation 3) used to build each split
register's stmtIdx -> occurrence-position index with its own full scan of the
before-body's occurrences, O(split registers x occurrences) per check (F4a,
2026-12-14). `groupOccurrences` now builds every split register's index in one
pass; the per-register maps hold the same positions in the same order, so the
verdicts are identical. `tests/gate/passes/reg-split-check-scan.test.ts` counts
the visits through the test-only `checkScanStats` on a 200-register,
800-occurrence body (160000 before, 800 now, bound 2 x N). It also checks the
grouping against a test-only copy of the old scan on 300 seeded random bodies,
and pins the verdict sequence that main 9f0e777a's checker gives on them. On
100 construct builds the output matched main byte for byte. Skipping the second
`match` after reg-split fires (plan F4c) was not shipped. The fixpoint argument
holds while the loop dataflow converges: per register it is a gen/kill
analysis, and each web's last strong def on every path to its uses lies in
that web. But `loopFixpoint` stops at `FIXPOINT_CAP` (24) iterations without
checking convergence. A capped `before` result is not a fixpoint, so
`analyzeFrame(after) === null` cannot be proved from the code.

The driver's whole-function guard still re-printed the whole function after
every pass that fired on it, and on rn-template's large module-root function
that print was ~0.9 s of the ~1.9 s the guard cost (the rest is `vm.Script`).
`parses` now prints through `printParseCheckSource` (`src/emit/print.ts`),
which reuses each statement's printed lines keyed by (statement identity,
depth): statements are immutable and `spliceList` keeps every untouched
sibling's identity, so only the spine down to the changed list is re-printed.
The memo is live only inside that call, where printing is "plain" (no `--jsx`,
no line-map/range hooks, two-space indent) and a statement's lines are a pure
function of (statement, depth); `printProgram` switches it off. The text handed
to `vm.Script` is byte-identical, so every verdict is unchanged
(`tests/gate/passes/parse-guard-memo.test.ts`). Re-parsing only the changed
statement was rejected: `let` redeclarations, label targets and directive
strictness are not local to one statement, and an exact-text verdict cache
was not pursued because a fired pass changes the text.

## Nested-list `registerUses` carry and `HBC2JS_PERF_SHADOW=1` (P-1 F1, 2026-12-14)

`expr-rebuild/check.ts` already carried the whole-function `registerUses` map
across a fold that edits `fnBody` itself (`noteRegisterUsesSplice`). A fold
inside an `if`/loop/`try`/`switch`/`labeled` body made `spliceList` build a new
`fnBody` that no memo knew, so the next driver iteration paid a cold
whole-function walk: one per nested fold. `noteRegisterUsesSplice` now also
records the proven window on the rewritten list, and `applyAstPasses` calls
`carryFnBodyFacts` right after `spliceList`, applying the same `- beforeMid +
afterMid` delta to the old `fnBody`'s map. It does this only when `spliceList`
replaced exactly one occurrence of the edited list. Every other case stays
cold. The pin is `tests/gate/passes/register-uses-nested-carry.test.ts`. It is
counted and load-immune: 400 nested folds must cost at most 2 cold
whole-function walks (400 before the fix), and every carried map must
deep-equal a cold recomputation over if/else/while/try/finally/switch/labeled
sites. Set `HBC2JS_PERF_SHADOW=1` (off by default) to re-walk every carried
map once with a cold `countUses` and throw `E_PASS_CRASH` on any difference
(entries are compared, not key order). The per-list stmt-index needs no
nested carry because it holds positions within one list. The
`exceptionLiveRegisters` half of F1 is not carried yet.

The window is held in a single module slot that `carryFnBodyFacts` reads and
clears on every splice, root or nested, and only applies when the slot's
`before`/`after` are exactly the driver's `list`/`after`. The first version
used a `WeakMap` keyed on `after` whose values held `before` strongly. Each
`before` was the previous generation's `after` key, so the newest list kept
every earlier generation alive (unbounded memory over a long fold run). A
GC-based test (`--expose-gc` set at runtime, `WeakRef` to generation 0) and a
structural test (no window held after a fold run) pin this. The shadow check
also runs for carried maps read through `registerUsesIfMemoised`, which is the
path `isDeadAfter` uses. `HBC2JS_PERF_SHADOW` is read at call time.

## Null certificates for unchanged statement lists (P-1 F2, 2026-12-14)

`applyAstPasses` re-matched every statement list after each accepted fold,
although `spliceList` keeps the identity of every list off the edited spine and
stage-B lists are immutable. A stage-B pass may now define the optional
`Pass.nullCertificate(list, ctx)`. The driver calls it right after `match`
returned `null` and stores the certificate per list, for one pass on one
function only. While the list keeps its identity and `holds(ctx)` is true, the
driver skips the re-match and replays the `ctx.refuse` calls the null match
made. The driver records those calls itself. `work` is still charged in full
per round, so `W_PASS_BUDGET` is unchanged. Only `expr-rebuild` adopts it. Its
certificate is the list of whole-function facts the null match actually
consulted, each with its yes/no answer: DB (`registerUses` equals
`{r, 1, 0}`), EX (`exceptionLiveRegisters(fnBody, list)` has the register) and
RJ (`rejectedCandidates` still maps the store to the same array). RJ is always
re-checked. DB and EX are skipped when `fnBody` is the one the facts came from.
The pin is `tests/gate/passes/expr-rebuild-null-cert.test.ts`. It is counted
and load-immune: 300 refused inner lists plus 300 root folds must cost at most
`3*(M+K)` `classifySite` calls. Without certificates this is 90,900; with them
it is 900. The test also covers on/off differentials, DB, EX and RJ flips,
refusal replay, the budget, and a deliberately optimistic certificate. With
`HBC2JS_PERF_SHADOW=1`, every certificate hit also runs the real `match` and
throws `E_PASS_CRASH` `null-certificate mismatch` if it returns a site or makes
a different refusal sequence.
## Parse-guard body stubs (P-1 F3, 2026-12-14)

The stage-B parse guard (`parses`, `src/passes/ast.ts`) used to print every nested function body on every memo miss, so a module factory's megabytes were re-printed and re-parsed per accepted rewrite. `src/passes/parse-stub.ts` now replaces a nested body whose verdict the guard already holds by its directive prologue, keyed by exact verdict context: body and params list identity, the inherited strictness (an unreadable prologue disables the walk), and the function's own generator/async flags and func/iife kind. Nothing under a class is stubbed or recorded, and a tree holding `raw` text or an unsafe comment is left whole. The saving is counted, not timed: `tests/gate/passes/parse-guard-stubs.test.ts` pins it through `_parseBytesForTests()` (bytes handed to `vm.Script`), alongside one test per key field, each red against a naive variant. On rn-template-0.72 (`HBC2JS_WORKERS=1`) the guard's parse bytes drop from 99,359,661 to 29,895,757 over the same 20,068 memo misses, with 35,912 stub substitutions, and the decompiled output is byte-identical. `HBC2JS_PARSE_STUBS=0` turns stubbing off. `HBC2JS_PARSE_STUB_SHADOW=1` also parses the full text whenever a stub was used, and throws `E_PASS_CRASH` on any verdict difference. That covers the one residual risk the spec-level proof leaves open: V8's lazy preparser propagating context differently. The rn-template shadow run had 0 mismatches.

Review follow-ups (review-p1f3, 2026-12-14). The lexical precondition now covers every verbatim text field, not only comments. A template quasi with an unescaped backtick or `${`, a quoted `lit` that is not one string-literal token, a regex pattern with a line terminator, or a `directive` outside the string-token rule leaves the whole tree unstubbed. Without that check, a quasi of a single backtick, paired with a comment holding one, could close a template across a stubbed body: the stubbed text parsed while the full text did not. That worked example is a test in `parse-guard-stubs.test.ts`. `mapStmtShallow` is exhaustive over `Stmt` (a `never` check), so a new statement kind cannot slip past the safety walk. Reduced nodes are reused when their children come out identical (per node and strictness), so a statement that holds a stubbed function expression keeps its identity and stays a `plainLineMemo` hit. The test counts print misses through `_plainLineMissesForTests()` (`src/emit/print.ts`). `HBC2JS_PARSE_STUBS=0` also skips `recordVerified`, so it gives a clean A/B. The shadow mismatch message names the stub count and the first five stubbed functions.

## Running a subset: `npm test -- <paths>`

`npm test` runs `tools/run-tests.mjs`. With no arguments it is the full gate
(typecheck, the gate globs, then the deferred UI e2e smoke file). With path or
glob arguments it runs **only those files** under `node --test` (no typecheck, no
e2e smoke); `-`-prefixed flags pass through to `node --test`. Before this, npm
appended the arguments to the last `node --test` in an `&&` chain, so the full
gate still ran. Covered by `tests/gate/docs/run-tests-script.test.ts`.
