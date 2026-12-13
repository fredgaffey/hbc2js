# 02 — `expr-rebuild` (stage B, catalogue row **R1**)

Reading list: `src/passes/README.md`, this file. The
framework it needs (`src/passes/ast.ts`, the stage-B driver, `ctx.fnBody`)
lands in `01-framework-fixes.md` first.

## 1. Purpose

The emitter prints one statement per instruction, so every value is a register
round-trip. This rung folds a register's value into the single place it is
consumed and deletes stores nobody reads. It is **first in stage B**
(`registry.ts` injects `after: ["expr-rebuild"]` into every other stage-B
rung, PL-11): no syntactic matcher can see through one-statement-per-instruction.

Before — `tests/fixtures/constructs/19-var-hoisting/v94.hbc`, `fn#1 "demo"`:

```js
r2 = r1.print;
r3 = undefined;
r0 = "x before declaration:";
r0 = Reflect.apply(r2, r3, [r0, r3]);
```

After:

```js
Reflect.apply(r1.print, undefined, ["x before declaration:", undefined]);
```

(`global-access` and `call-shape` then finish it into `print("x before
declaration:", undefined)`.)

## 2. Baseline shape

`src/emit/function.ts` declares the frame as `let r0, …, rN`; `src/emit/lower.ts`
emits `assign(R(dst), value)` per instruction, i.e. `{k:"expr", expr:{k:"assign",
target:{k:"ident", name:"rN"}, value: E}}`. Registers are reused aggressively —
on `02-while-loop` v94 `r8` is stored six times inside one block's run — so
**any rule requiring a register to be single-def over the whole function folds
almost nothing**; the deadness condition in §4 is what makes this rung pay.

## 3. AST shape the rung owns

Match/rewrite: `let`/`decl` of `rN` (read only), `expr` statements whose
expression is an assignment to `ident rN`, and any `Expr` containing
`ident rN`. **Must not touch:** statement *order* of anything impure, `try`
and loops as structure, `__pc`/`__exc`/`__state*`/`__sent`/`__isReturn`/
`__done` (they are ordered protocol effects, never registers), env slots
`_eD_S`, `_fnN`, `__hbc*`. Only names matching `/^r\d+$/` are registers.

## 4. Matcher

Site = one statement list `L` (`ctx.fnBody` reachable, innermost first). Return
the **first** applicable of R1a/R1b/R1c, capturing exactly one site per call.

Define *simple* statements as `k ∈ {expr, init, decl, comment}` — these cannot
transfer control. Define `mentions(s, rX)` as any `ident rX` anywhere in `s`,
including nested lists and nested `func` bodies.

**Deadness of `rX` after index `j` in `L`.** One of:

* **(D-a) rewritten in the run.** There is `k > j` with `L[k]` a plain store
  `rX = …` (target exactly `ident rX`); every statement in `L[i+1..k-1]` is
  simple; and no statement in `L[j+1..k-1]` mentions `rX`. Reads of `rX`
  elsewhere in the function are then irrelevant: they execute either before
  `L[i]` (unchanged — the store is only deleted, never moved earlier) or after
  `L[k]` has rewritten `rX`, and nothing between can observe the old value.
* **(D-b) single-use in the function.** `identUses(ctx.fnBody, rX)` reports
  exactly one write (at `i`) and one read (at `j`), and `nested === 0`.

Refuse if neither holds. Refuse whenever `identUses(...).nested > 0`
(a nested `func` captures the register).

**R1a — forward inline.** `L[i]` is `rX = E`; `L[j]` (`j > i`) reads `rX`
exactly once, in the *top-level* expression of a statement of kind `expr`,
`init`, `return`, `throw`, or in the `test` of an `if`/`while`/`do-while`/`for`
or the `disc` of a `switch` (never inside a body, never inside a nested `func`);
`rX` is dead after `j` (above); and the value may legally travel from `i` to `j`:

* if `isPure(E)`: every statement in `L[i+1..j-1]` is simple, `isPureStmt`,
  does not mention `rX`, and does not write any register `E` reads;
* else: `j === i + 1` (no intervening statement at all), and inside `L[j]`
  the read of `rX` is the first observable evaluation (`firstReadOrder` in
  `src/passes/ast.ts`: only literals, non-global binding reads `E` does not
  write, closures and `isPure` operators come before it, never under a
  `&&`/`||`/`?:` branch; the emitter's `Reflect.apply(F, T, [A…])` evaluates
  `F, T, A…`). Without it `rT = X.Text; r1 = r3.createElement(rT, null)`
  folded to a call that reads `r3.createElement` before `X.Text`
  (fix-jsx-read-order, construct fixture 360). A binding read ahead of it
  must also not be an env slot `_eN_k`: an impure `E` (a call, an iterator)
  can reassign a captured variable even though it writes no `_eN_k`
  syntactically. `r5 = arraySpread(T, it, 0); r0 = arraySpread(T, _e1_0, r5)`
  (the source `f(...it, ...x)`, the previous spread's index passed last)
  folded to a call that read `x` before the iterator reassigned it
  (huntf-1214, construct fixture 1190).

**R1b — dead store.** `L[i]` is `rX = E` and `rX` is dead after `i` (use `j =
i` in the deadness test). Refuse when `E` is `ident rX` (that is R1c).

**R1c — self-move.** `L[i]` is `rX = rX`. Always matches; always safe.

## 5. Writer

* **R1a**: delete `L[i]`; in `L[j]` replace the single `ident rX` with `E`.
  Never re-parenthesise — `src/emit/print.ts` owns precedence.
* **R1b**: if `isPure(E)` delete `L[i]`; else replace it with `{k:"expr",
  expr: E}` (the effect stays, the store goes).
* **R1c**: delete `L[i]`.

Nothing else in the list moves. The `let r…` declaration is **not** touched
here — `01`'s F10 finaliser prunes it after the whole stage-B pipeline.

## 6. Checker

Class: **expression-only** (ladder §4.3). `check` calls
`expressionOnlyCheck(before, after)` — `effectSequence` deep-equality plus "no
`rN` read before its def" — and then re-asserts what `rewrite` assumed:

1. the deadness branch it used still holds on `before` (recompute; do not trust
   captured data);
2. for R1a with impure `E`, `j === i + 1` in `before`;
3. for R1a with pure `E`, every skipped statement is `isPureStmt`, mentions
   neither `rX` nor any register `E` reads as a *write*;
4. `identUses(after, rX).reads` is exactly `identUses(before, rX).reads - 1`
   and `.writes` is one fewer;
5. `nested === 0` for `rX` in `before`.

**Carried live-in reads (rt-fcall4).** "No `rN` read before its def" refuses
only a violation the rewrite *introduces*: a register already read before its
first def in `before` (live into the list, then reassigned in it) is carried
when its first def is the same statement in the unchanged prefix or suffix,
so every read ahead of that def still sees the live-in value, with no def in
between. The old form refused every fold in any such list, even folds that
never touch the register, which left fixture 170's `o.n.call(t, 1, 2, 3)` as
`Reflect.apply`. A frame that runs `ThrowIfThisInitialized` (a derived
constructor, or a frame a derived `new` was inlined into) keeps the strict
form (`carryLiveIn: false`). Those frames always contain such a register (the
dead `Mov` of the uninitialised `this` slot), so they never folded before, and
super-call, inline-new (a lock-step comparison of the inlined copy against the
constructor body) and private-fields match their unfolded statements. Turning
it on there printed `if (__hbc_empty !== __hbc_empty)` and broke fixtures
81/88/91/110. Fixture 345 (passes-roundtrip-getbyidreg) is the loop-body
case: `i` in `s[i](); i = i + 1` is read before its first def in the body
(the previous iteration's value), so the strict form left `s[i]()` as
`Reflect.apply`, whose global read shifted later registers (round-trip
`diff:GetById(reg)`); its getter-ordered twin pins the element read before
the call. It also exposed a super-call bug, now fixed: deleting a dead
`let T = __hbc_empty;` dropped T's only declaration.

The driver adds `parses(fnBody)` once per function (01 F1) and `checkBindings`
(EM-01) runs afterwards over the whole program.

## 7. Ordering, refusals, fixtures, metrics

**Ordering.** `stage: "B"`, first in `REGISTRY`'s stage-B block, no `after`;
every other stage-B rung gets `after: ["expr-rebuild"]` injected. **IR
ownership** as §3: never reorder an impure statement, never cross a
control-flow statement — a value travels only inside one straight-line run of
one list.

**Refuse (per-site abandonment, each with a distinct `reason` string):**

* `nested-capture` — a nested `func` mentions `rX`.
* `not-dead` — neither (D-a) nor (D-b).
* `impure-move` — `E` impure and `j > i + 1`, or something observable in `L[j]` is evaluated before the read.
* `input-clobbered` — a skipped statement writes a register `E` reads.
* `env-slot-order` — `E` reads a lexical environment slot (`_e<env>_<slot>`)
  and a skipped statement stores into a slot of the **same** environment.
  Value-safe (two slots are two independent bindings) but it swaps the two
  operations in the emitted JS, and therefore the order of the
  `LoadFromEnvironment`/`StoreToEnvironment` pair hermesc emits when the
  decompiled source is recompiled. The shape is `arr[i++]` with `arr` and `i`
  captured by one environment at different slots: the baseline emits the
  base's load first, exactly as the original bytecode and as ECMAScript
  member-expression evaluation order both require, and folding the base into
  the member expression moves it past the index's store-back. Added 2026-09-05
  with `tests/fixtures/constructs/71-env-slot-captured-index` and
  `tests/gate/passes/env-slot-order.test.ts` (docs/BUGS.md 2026-09-01
  "captured-variable declaration order" row). Cross-environment moves, and
  moves over register-only statements, are unaffected.
* `env-slot-before-impure` — `E` is impure and `L[j]` evaluates an
  environment-slot read (`_e<env>_<slot>`) before the read of `rX`: `E` may
  run code that stores the captured variable, so the read would see the old
  value (huntf-1214, fixture 1190: `f(...it, ...x)`, the first spread's
  iterator reassigns `x`). Sound but broader than the bug (any slot, not only
  slots another frame stores); reported as `W_PASS_REFUSED` (info) so its
  corpus cost is countable. Split out of `impure-move` 2026-12-14.
* `use-under-control-flow` — the only read is inside a body, not a test.
* `two-reads` — `L[j]` reads `rX` more than once (folding would duplicate an
  effect or an allocation).
* `protocol-name` — the target is `__pc`, `__exc`, `__state*`, an env slot, or
  anything not matching `/^r\d+$/`.
* `generator-frame` — the function is a v≤96 generator body (`ctx.cfg` says the
  function is a generator): registers there are restored across suspensions by
  `__hbc_makeGenerator`, so a "dead" store may be read after a resume.
  Refuse the whole function; `yield-recovery` (batch 4) revisits this.

**D14.** The rung moves only pure values and only forwards inside a
straight-line run, so evaluation order, TDZ traps and the shared-`let`
loop binding are untouched. It must never delete a `member` read (a getter is
an effect — `isPure` returns false for `member`, which is what forces that).

**Fixtures (red→green).** `targets: ["19-var-hoisting", "02-while-loop",
"01-if-else-chain"]`. Unit tests on hand-built lists
(`tests/gate/passes/synth.ts`): ≥1 positive per rule; negatives for
`two-reads`, `impure-move`, `nested-capture`; ≥1 site the `check` refuses.
Red→green at all five HBC versions plus `.min`/`.obf`.

**Corpus metric** (`tools/passes-metrics.mjs`, 01): total `rN` identifier
occurrences over `tests/fixtures/constructs/**` at v94 must fall by **≥ 50 %**,
and median statements per emitted function by **≥ 35 %**, with 492/492 fixture
PASS unchanged and PL-09 (PASS with passes on *and* off) holding.

**Estimated size:** ~200 lines across `match/rewrite/check`, ~250 lines of
tests. The largest rung in batch 1 and the one to review hardest.

## 8. Amendment 2026-09-04 — `for` headers (fuzz family F2)

`topLevelExprOf` names the one field the writer may fold into, which for every
loop is `test`. A `for` also has `init` and `update`, and both were invisible
to §4's scans, which is unsound in two directions:

* `init` runs **before** the first `test`. An `init` that stores to `reg`
  therefore redefines it before anything in the loop can read the incoming
  value (the scan must treat the `for` as a redefinition, never take the
  `test`'s read as the site's consumer `j`), and an `init` that *reads* `reg`
  consumes the value outside the writable field (a read).
* An `init` that writes an input of the folded value `E` clobbers it before the
  first evaluation of the folded test — `loopTestGuard`'s existing body/`update`
  invariance check does not cover it, so it refuses with `input-clobbered`.
* An `update` that reads `reg` is a genuine read of the value (a bare `update`
  *store* settles nothing: a `break` can leave the loop before it ever runs, so
  the scan carries on exactly as before).

Implemented as `forHeaderVerdict` in `match.ts`, consulted by `classifySite`'s
forward scan and by `branchVerdict`. Regression: construct fixture
`60-for-header-init-clobber`, adversarial fixture `46-fuzz-let-capture-branch`,
and the `F2:` unit tests in `tests/gate/passes/expr-rebuild.test.ts`. Found by
the construct fuzzer (docs/BUGS.md family-F2 row): the real v96 bytecode of a
dead `AddEmptyString` in front of a loop limit folded `r4 < 2` into
`r4 < "" + outer`, i.e. `0 < "0"`, and the loop never ran.

## 9. Amendment 2026-11-30 — skip a checker-rejected candidate (ladder-1130)

The stage-B driver refuses a pass's whole statement list when `check` rejects
one site (`applyAstPasses`, `refused.add(list)`), and the matcher always
offered the *first* candidate in a list. So one candidate `classifySite`
accepted but `expressionOnlyCheck` could not prove (the emitter's
`Reflect.apply(...)` argument folds, live-in self-reads) left every later fold
in that list undone, often a whole function body. Measured with
`tools/passes/refusal-census.ts` (W_PASS_REFUSED/W_PASS_ABANDONED by pass and
reason): rn-template 0.72 had 1,404 abandoned expr-rebuild lists, and
react-navigation-example 0.85.3 about 3,500.

**Rule.** For each accepted candidate, `match` now pre-runs exactly the
checker's expression-only obligation (`expressionOnlyCheck` from `../ast.ts`,
same `carryLiveIn` as `check`). When it fails, the candidate is refused as
`effect-check-prefilter` and the scan moves on to the next one. A WeakMap keyed
on the store statement remembers the exact `[i, j]` statement objects it was
judged against. A hit can only skip a candidate, never accept one. The driver
still runs the full `check` on whatever `match` returns, so the checker stays
independent.

**Checker change (framework, `src/passes/ast.ts`).** The read-before-def
obligation also carries a register that is read before its first def in both
`before` and `after` when the rewrite deleted its first def (so `after`'s
first def is an unchanged suffix statement) and every such read lies in the
unchanged prefix. Then the same prefix statements read the live-in value both
times. A first def that is itself rewritten stays refused (rt-fcall4), so the
self-reading fold `r5 = r5.RegExp; r5 = r5.prototype` is still skipped by the
prefilter, not carried. This is the rn-template fn#26 shape
`r3 = r0.p; r0 = globalThis; r0 = H; ...`. The brute-force reference applies
the same rule, and the differential test holds. A read moved ahead of the first
def outside the prefix is still refused (unit test).

After: rn-template has 0 lists abandoned for those two reasons. 1,894
candidates in 826 functions are skipped one by one instead. The 16
`rewrite did not remove the expected read` abandons are unchanged (that is
`check`'s own delta obligation, which is not pre-run). Tests:
`tests/gate/passes/expr-rebuild-skip-rejected.test.ts`.

## 11. Amendment 2026-11-30 — exception-live stores (pcclean-1130)

D-a (the local dead-store proof) only follows the normal path. Inside a
`try` block, `r0 = r2; f(); r0 = r2 + r1;` looks dead at the first store,
but if `f()` throws, the handler sees `r0`. Rule: a write to a register in
`exceptionLiveRegisters(fnBody, list)` (framework, `src/passes/ast.ts`: the
live-in registers of every enclosing handler/finalizer — read before a
top-level plain store redefines them) is never credited dead by D-a; D-b
already counts those reads. The checker refuses any R1a/R1b removal of such
a write on its own, before re-running `classifySite`. Fixture
610-try-tail-overreach (`plain`) pinned it; unit test
`tests/gate/passes/expr-rebuild-try-handler-live.test.ts`.

Widened the same day (fuzz2-1130, app fuzzer, noReturn shape at HBC 94):
the live-in of a handler that can finish normally, or `continue`/`break`
out of itself, also includes every register read in what runs after it
(`continuationAfter(fnBody, handler)`, minus the handler's own top-level
plain stores). The motivating shapes are `try { h = mix(h, a()); h =
mix(h, b()); } catch {}` followed by a read of `h`, and the state-machine
lowering whose `catch` sets `__state` and re-enters the dispatch loop, so
the read sits in another `case`. A handler ending in `return`/`throw` (not
a same-frame resume) adds nothing. The checker does not rely on the shared
helper for this: `readAfterEnclosingHandler` walks from `fnBody` to the
enclosing `try` blocks and scans each handler and its continuation itself.
Fixture 690-catch-reads-prior-store; unit test
`tests/gate/passes/expr-rebuild-handler-continuation.test.ts`.

Narrowed 2026-12-13 (liveness-review-1213, design reviews of the liveness
helpers): a handler's top-level store only kills its register for the
continuation when no earlier handler statement can `break`/`continue` out
past it (`leavesEarly`), and a handler only "ends abruptly" when, besides
its last statement returning or throwing, no statement in it can
`break`/`continue` out. `catch (e) { if (c) break L; h = e.v; }` hands the
try block's intermediate `h` to the code after `L`: at HBC 98/99 hermesc
keeps it in a temp and `Mov`s it into `h`'s register between the two calls,
and that Mov was folded away. Both `exceptionLiveRegisters` and the
checker's `readAfterEnclosingHandler` changed. Fixture
980-catch-break-before-store; unit test
`tests/gate/passes/liveness-review-1213.test.ts`.

## 12. Amendment 2026-11-30 — sound prefilter classes (exprpre-1130)

Classifying the section-9 skips (throwaway instrumentation on the
`effect-check-prefilter` refusals, counted as rejection events since a candidate can be judged more than once): on rn-template, 2,617 of the 3,624
rejections changed the effect sequence and 1,007 were read-before-def. Almost
none had any statement between def and use. Two classes were sound folds.

| class | rn-template | rule |
|---|---|---|
| fold into a `Reflect.apply`/`Reflect.construct` argument list (the outer callee read moves ahead of the folded call) | 2,616 | the emitter's own callee is not a program read |
| live-in register whose first def is the folded store (`r1 = _e13_0; r1 = r1[r4]`, `r1` read earlier) | 804 | rewritten first def carried |
| left: 203 read-before-def (mostly the self-reading `r5 = r5.RegExp; r5 = r5.prototype`), 1 effect reorder | 204 | still refused |

**Effect model (framework).** `effectSequence` no longer records the callee
read of an emitter `Reflect.apply`/`Reflect.construct` (`isEmitterReflectCallee`:
an unmarked bare `Reflect`). It stands for a `Call`/`Construct` instruction, so
the original program never performs that read. A program's own `Reflect`
(`globalThis.Reflect`, or `global: true` after global-access) is still a
member read. **Read-before-def.** The section-9 carry also covers a first def
in the changed middle of both lists, when every read ahead of it, in `before`
and in `after`, is in the unchanged prefix. This is opt-in
(`carryRewrittenFirstDef`): the check cannot tell `r3 = 1` from `r3 = 5`, so
only expr-rebuild uses it, because its checker re-proves the folded value
(`classifySite` plus the exact-shape re-derivation). Every other rung keeps
the rt-fcall4 refusal. Derived-constructor frames keep the strict form. The
brute-force reference mirrors the rule. A `rN = __hbc_b_apply(...)` spread
staging store is never folded (refusal `spread-staging`). It is spread-rest
S2's anchor, and without the callee read it would fold into the next call
first (fixture 40).

After: `effect-check-prefilter` 2,516 → 191 (rn-template), 4,490 → 1,502
(react-navigation). `rN` mentions 79,261 → 78,516 and 251,339 → 249,091.
Tests: `tests/gate/passes/expr-rebuild-prefilter-classes.test.ts`, fixtures
670-reflect-apply-arg-fold and 671-livein-first-def-fold.

## 13. Amendment 2026-12-02 — a loop test after a body that redefines `rX` (app-fuzz seed 1102)

A loop consumer `j` is refused (`loop-variant-input`) when the loop's body, or
a `for`'s `update`, writes the folded register itself, not only one of the
value's inputs. A `do-while` test runs only after its body, and a
`while`/`for` test re-runs after it, so with such a write the test never reads
the store at `i` on its own. The scan stops at the body's write (`dead`), so
before this check the fold went through: v98/v99 printed fixture 550's inner
`do { … } while (b < 3)` as `while (_e1_5 < 3)` and ran the inner loop once.
Pinned by `tests/gate/passes/expr-rebuild-do-while-body-def.test.ts`.

## 14. Amendment 2026-12-14 — an escape must not hide a later read (gen1-1214, gen3-1214)

D-a's scan treats a statement that escapes on some path (a `try` whose
handler `continue`s, or `break`s to a label outside the site) as terminal
`clear` and stopped there. A loop body and a `try` block are scanned with
`CLEAR` as their continuation and hand back anything but `read` as "carry on
past this statement", so a read placed after such a `try` in the same body
was never seen: the scan went on past the loop, met a later store, and
credited it as the redefinition. Rule (`scanFrom` in `match.ts`): when a
statement ends the scan with `clear`, the rest of the list is still scanned
(a sure top-level store still kills); if a read is reachable there the
verdict is `read`, since the statement may fall through on another path.
Two random-generator finds, both HBC 84/94 only (where try-tail moves the
read out of the guarded `try`): a hoisted constant read after a for-of
`continue`'s try region (gen1-1214, fixture
`1121-loop-try-escape-hides-read`, printed `f(undefined, 0)`) and an
entry-hoisted do-while bound after a `try` whose finally copy escapes
(gen3-1214 seed 67, fixture `1140-loop-try-escape-hides-entry-read`). gen1
first fixed it by rescanning a `clear` loop body / `try` block with fall-off
counted as `dead`; land9-1214 kept only the `scanFrom` rule, which covers
both fixtures and both unit tests (`tests/gate/passes/expr-rebuild.test.ts`,
`tests/gate/passes/expr-rebuild-loop-escape-hides-read.test.ts`) with one
mechanism. Construct-fixture outputs (all versions, passes on) are
byte-identical apart from the new fixtures.
