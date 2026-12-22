# 03 — `global-access` (stage B, catalogue row **R2**)

Reading list: `src/passes/README.md`, this file.
Depends on `01-framework-fixes.md`; runs after `expr-rebuild`.

## 1. Purpose

Every global read in Hermes bytecode is `GetGlobalObject` + `TryGetById`, which
`src/emit/lower.ts` lowers faithfully to a guard plus a member read. Three or
four printed lines per `print(…)` call is the single loudest noise in the
baseline. This rung turns the guarded read back into a bare identifier.

Before — `19-var-hoisting/v94.hbc`, `fn#1 "demo"`, after `expr-rebuild`:

```js
r1 = globalThis;
if (!("print" in r1)) {
  throw new ReferenceError("Property 'print' doesn't exist");
}
Reflect.apply(r1.print, undefined, ["x before declaration:", undefined]);
```

After:

```js
Reflect.apply(print, undefined, ["x before declaration:", undefined]);
```

## 2. Baseline shape

`lower.ts` emits, for `TryGetById dst, obj, "p"`:

```ts
{ k: "if",
  test: un("!", bin("in", lit(quote(p)), obj)),
  then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"),
           args: [lit(quote(`Property '${p}' doesn't exist`))] } }],
  else: [] }
```

followed by `dst = obj.p`, `obj` being whatever register `GetGlobalObject`
wrote (`set(dst, id("globalThis"))`). After `expr-rebuild` the member read is
usually already inlined into its consumer, so the guard and the read sit in the
same list but are not adjacent.

The same guard precedes a `TryPutById` store (hermesc's strict-mode write of
an undeclared global, `x = v` with no `x` binding): the store throws a
`ReferenceError` when the property does not exist, so the emitter writes
`if (!("x" in G)) throw ...; G.x = v` rather than a plain store that would
create the global (huntf-1214, fixture 1191). This rung folds only guards
followed by a read; the guarded store is left as emitted (a strict-mode
`x = v` fold is a possible readability follow-up).

## 3. AST shape the rung owns

May match/rewrite: the guard `if` above, `ident globalThis`, `member` reads
whose object is a proven global reference, and the `rX = globalThis` store once
its last use is gone. **Must not touch** any other `throw`, any `member`
*write* to the global object, or the `DeclareGlobalVar` idiom (§7).

## 4. Matcher

Site = one statement list `L`.

**Proving a global reference.** `G` is a global reference when it is either
`{k:"ident", name:"globalThis"}`, or `{k:"ident", name:"rN"}` such that
`defUse(ctx.fnBody)` gives `rN` **exactly one** write in the whole function,
that write's value is `{k:"ident", name:"globalThis"}`, and
`identUses(ctx.fnBody, rN).nested === 0`. Anything else: refuse
(`unproven-global`).

**R2 — guarded global read.** `L[i]` is a guard `if` matching §2 *structurally*
(negated `in`, string-literal left operand `p`, a single `throw new
ReferenceError` in `then`, empty `else`), whose right operand is a global
reference `G`; and there is a first `j ≥ i + 1` in `L` whose statement contains
a `member` read `{k:"member", obj: G′, prop: lit(quote(p)), computed:false}`
with `G′` the *same* expression as `G` (`ident` name equality). Additional
conditions, all required:

1. `isSafeIdentifier(p)` — `p` is a valid, non-reserved identifier.
2. `p` is not bound anywhere that would shadow it: it is not in
   `freeNames(ctx.fnBody)` as a *declared* name — not a register name, not an
   env slot `_eD_S`, not `_fnN`, not a parameter, not `__hbc*`/`__pc`/`__exc`,
   and not declared by any `decl`/`init`/`func` in `ctx.fnBody` or in any
   enclosing function the rung can see. When in doubt, refuse (`shadowed`).
3. No statement in `L[i+1..j-1]` writes `G`, writes the property `p` on `G`, or
   contains another guard for `p`.
4. The member read at `j` occurs **exactly once** in that statement.
5. **Loop re-entry** (added 2026-09-04, docs/BUGS.md T14). Conditions 3 and
   the global-reference proof above are both *chronological*: they read "later
   in the list" as "later in time", which only holds while control passes
   through the site **once**. If `L` is (transitively) inside a loop body, a
   write that sits after the read in program text runs *before* it on every
   repeat visit. So: let `B` be the body of the **outermost** loop
   (`while`/`do-while`/`for`, labelled or not) that transitively contains `L`
   — outermost, because a clobber in an outer loop can precede the read on
   that outer loop's re-entry just as an inner one can. If `B` exists and any
   write to `G`'s register anywhere in `B` (before or after the read, at any
   nesting depth, excluding a nested `func`'s own frame) has a value other
   than `{k:"ident", name:"globalThis"}`, refuse (`loop-reentry-clobber`). A
   write valued `globalThis` re-establishes exactly the value being proven and
   is not a clobber. Where no loop encloses `L`, the whole-function proof is
   unchanged — which is what keeps §7's `targets` green, since Hermes's reuse
   of the `globalThis` register for scratch after the last guarded read can
   never run again before that read outside a loop.

   *Implementation note.* The enclosing loop is computed from `ctx.fnBody` by
   locating `L` **by identity** (`outermostLoopBodyContaining` in `match.ts`),
   not plumbed through `classifySite`'s signature: `stmtLists`
   (`src/passes/ast.ts`) hands the driver the very arrays that live inside
   `ctx.fnBody`, and `check` is given that same `before` array, so both sides
   re-derive the identical verdict with no signature change — the smaller of
   the two options. A list that is not found under any loop (including
   `ctx.fnBody` itself) is treated as non-loop.

6. **Pre-guard clobber** (added 2026-09-04). Condition 5's companion: same
   root cause (`isProvenGlobal` is position-blind), the other region. Condition
   3 scans only `L[i+1..j-1]` — *between* the guard and the read — so a write
   between the `globalThis` store and the **guard** was seen by nothing at all,
   no loop required. The flat list `[r1 = globalThis; r1 = other;
   guard(r1,"p"); r0 = r1.p]` was accepted and folded to bare `p`, though `r1`
   is `other` at the read. So: the **last** write to `G`'s register that can
   reach the guard in flow order must be valued `{k:"ident",
   name:"globalThis"}`. The approximation stage B can express, and the one
   implemented (`hasPreGuardClobber` in `match.ts`): walk `L[0..i-1]` plus
   every enclosing list's statements *before* the one containing `L`, outward
   to `ctx.fnBody`, at **any nesting depth**, and take the last write found.
   If it is not the `globalThis` write, refuse (`pre-guard-clobber`). Because
   the proof above already fixes exactly one write in the whole function as
   `globalThis`-valued and chronologically first, "the last pre-guard write is
   the `globalThis` one" and "no other write precedes the guard" are the same
   condition. `if`/`else` are alternatives (entering one never inherits the
   other's writes); a `try`'s `block` *does* precede its `handler`, so a site
   in the handler inherits the block's writes; a loop body's own later
   statements are condition 5's business, not this one's.

   Two deliberate limits, both **measured** over the whole construct corpus
   (61 constructs x 5 versions x plain/`.min`/`.obf`), not argued:

   - *No pre-guard write visible at all is not a refusal.* Control-flow
     flattened (`.obf`) output puts `rN = globalThis` in one `__pc` dispatch
     case and the guards in others, so the store is nowhere in the site's
     textual prefix even though it dominates. Refusing there costs 141 of the
     768 corpus outputs their folds (every `.obf` tier at v84/v94/v96) for no
     soundness gain over the pre-existing whole-function proof, which is
     exactly as position-blind about that case as it has always been. This
     condition only adds information when a write *is* visible before the
     guard.
   - *A write on a path that cannot reach the guard still refuses.* The walk
     is flow-order but not path-sensitive: a write inside an `if` whose branch
     ends in `throw` is counted, because proving the branch untaken needs
     reachability analysis stage B does not have. Measured cost: the two
     guards in `14-nested-try-catch/*.obf` at all five versions, where
     `r3 = r3.Error` sits in a branch that always throws. Readability only —
     the refusal direction is the safe one.

   *End-to-end status.* This is **not** a synthetic-only defect. The comment
   in `match.ts` claiming "Hermes's allocator does not reuse a live register"
   is not a guarantee the rung can lean on: `14-nested-try-catch/*.obf` is
   real Hermes output in which the `globalThis` register `r3` is reused for
   `r3.Error` before two later guards on `r3`, and the pre-condition-6 rung
   folded both of those reads. It is harmless *there* only because the
   clobbering write sits on an always-throwing path. Regression tests:
   `tests/gate/passes/adversarial-ladder.test.ts` section 5b (AST + `node:vm`
   divergence) and the `14-nested-try-catch` `.obf` tests in
   `tests/gate/passes/global-access.test.ts`.

7. **Local-store proof** (added 2026-11-09, roundtrip `diff:JmpTrue(label)`
   bucket; `isLocallyProvenGlobal` in `match.ts`). An *alternative* to the
   whole-function proof and conditions 5-6, decided per site. Hermes often
   loads `globalThis` into a register that held an unrelated value earlier in
   the function (`r0 = a > b ? a : b; ... r0 = globalThis; guard(r0,"Math");
   r2 = r0.Math`), so the "first write is the only `globalThis` write" rule
   refused, and the read round-tripped as `GetGlobalObject; TryGetById
   globalThis; IsIn; JmpTrue ...` instead of one `TryGetById`. The site is
   proven when (a) some `L[k]`, `k < i`, is exactly `rN = globalThis`, (b) no
   statement in `L[k+1..i-1]` or `L[i+1..j-1]` writes `rN` at any depth
   (`identUses(...).writes`, so a write buried in an expression counts), and
   (c) `L[j]` writes `rN` nowhere, or is exactly `rN = value` with no write to
   `rN` inside `value`. Sound because a structured list is only entered at its
   start and a `break`/`continue` landing inside it lands after the statement
   that holds it, so every arrival at the guard (every loop re-entry
   included) has just run `L[k]`; this subsumes conditions 5 and 6. `check`
   re-derives the same predicate from `before`. Where (a)-(c) fail, the
   whole-function proof and conditions 5-6 decide as before, so the
   two-store ambiguity stays refused whenever no store dominates the guard
   from inside its own list. Side change in `check`: its final
   "no register read before its first def" guard now only flags registers the
   rewrite *newly* reads early, since a nested list (the usual condition-7
   site) legitimately reads registers defined outside it. Absent-global
   semantics are unchanged: the bare identifier recompiles to the same
   `TryGetById`, so under Hermes it throws the same `ReferenceError`.
   Fixture `210-global-guard-reused-register` (`pick`, a loop, `def`, an
   absent global, a shadowing local `Math`) is T2 PASS at 84/94/96/98/99;
   tests in `tests/gate/passes/global-access-local-store.test.ts`.
   *Measured* (react-navigation-example-0.85.3, v98, passes-on, against
   `integrate-1109n`): IDENTICAL 7382 -> 7489 of 14437; `diff:JmpTrue(label)`
   308 -> 62, and the other label buckets fall too (`JmpFalse` 106 -> 59,
   `JStrictEqual` 96 -> 57, `JEqual` 60 -> 26, `JmpTypeOfIs` 57 -> 34,
   `GetGlobalObject(reg)` 75 -> 19). Growers are next differences in the
   functions that moved: `diff:GetGlobalObject/CreateClosure` 18 -> 214 (the
   source `Object.defineProperty(o, k, {get: g})` evaluates `Object` before
   it creates the getter closure, while the decompiled text creates the
   closure into a variable first), `TryGetById(reg)` 109 -> 160 and
   `GetById(reg)` 212 -> 248. Six IDENTICAL functions went DIFFERENT
   (modules 129, 251, 704). The decompiled text of all six is unchanged. The
   recompiled module has one function fewer, so the harness pairs them with
   their neighbours: a pairing artefact, not a decompile change.

Match data: `{ guardIndex: i, useIndex: j, name: p, global: G }`.

Only the *first* guard/read pair in the list is captured per call; the driver
re-runs the rung until it stops matching, so a list with twelve guards is
rewritten twelve times, each with its own `check` and its own abandonment.

## 5. Writer

Delete `L[i]`; in `L[j]` replace that one `member` node with `{k:"ident",
name:p}`. Nothing else moves. A now-dead `rN = globalThis` store is **not**
removed here (`expr-rebuild`'s R1b has already run and cannot see the
deadness this fold creates). **Fixed 2026-09-05** (docs/BUGS.md, was: "the
store rides all the way to emit and round-trips as a live
`GetGlobalObject`+`TryGetById` `hermesc -O` cannot prove dead" — not a
readability-only residue, a real E2E round-trip regression, top bucket
`diff:TryGetById(string)`): a dedicated rung, `globalthis-dead-store`
(docs/LOWERING-CATALOGUE.md R11, `src/passes/globalthis-dead-store/`),
registered immediately after this one and before every renaming rung
(`fn-naming`/`reg-split`/`var-naming`, the `try-clean`/R8 ordering pattern —
so a register its deletion exposes as dead never reaches a renaming rung
first), deletes the store once a position-sensitive scan (`isDeadLocally`,
the same "read before the next redefinition?" question `expr-rebuild`'s own
R1b/D-a asks, needed here rather than a whole-function read count because a
register a `globalThis` store fed can be reused for a later, unrelated value
whose own read must not be mistaken for a survivor of *this* store) proves
its value is never read. `var-naming`'s "globalThis alias -> refuse" rule
(spec 07 section 4.2 item 2) stays exactly as it was: it is not this rung's
job to delete a binding, and by the time `var-naming` runs the dead alias is
already gone.

## 6. Checker

Class: **expression-only**, plus the ladder §4.3 extra: *the dropped guard's
property name equals the member read that follows it* — the `in` check and the
read are one effect, and that identity is the whole justification for deleting
the guard. `check` therefore asserts, recomputing from `before`:

1. `before[i]` is structurally the §2 guard, for name `p`, on `G`;
2. `before[j]` contains exactly one `G.p` read and `after[j-1]` contains
   exactly one `ident p` in the same position;
3. `expressionOnlyCheck(before, after)` **after normalising** the one effect
   pair the rung is licensed to change: the `member` read of `G.p` in `before`
   maps to a bare-identifier read in `after`, and the guard's `in` test plus its
   unreached `throw` disappear. Implement this as: `effectSequence(before)`
   with the guard's effects and that member read removed must deep-equal
   `effectSequence(after)` with the corresponding identifier read removed;
4. `G` is still a proven global reference (§4) in `before`;
5. `p` is not a declared name in `before` (re-run the §4.2 test);
6. §4 condition 5 holds for `before` as the site list — the site is not inside
   a loop whose outermost body clobbers `G`'s register
   (`loop-reentry-clobber`). Re-derived here independently of `match`, like
   every other item.
7. §4 condition 6 holds for `before` as the site list with the recovered
   `guardIndex` — no write that reaches the guard in flow order clobbers
   `G`'s register (`pre-guard-clobber`). Re-derived here independently of
   `match` (item 4c in `check.ts`), like every other item.

## 7. Ordering, refusals, semantics, metrics

**Ordering.** `after: ["expr-rebuild"]`, and **before `call-shape`**
(`before: ["call-shape"]`): `Reflect.apply(r0.print, undefined, …)` must become
`print(…)`, not `globalThis.print(…)`.

**`DeclareGlobalVar` is out of scope — a deliberate departure from the ladder.**
The ladder's R2 also asks for `hasOwnProperty(globalThis,"d") ‖ globalThis.d =
undefined` → `var d`. **Refuse it.** The emitter wraps the module in an IIFE, so
a `var d` there is function-scoped and creates no property on the global object,
while the bytecode provably does create one. The harness's `globals` trace
record sees exactly that difference, and D14 says print what the bytecode does.
Leave the pair alone; the readability cost is two lines in the global function
only. Record the reason `global-var-declaration-is-observable` if a
site is otherwise tempting.

**Refuse (per-site):** `unproven-global`, `loop-reentry-clobber` (§4
condition 5: the site is inside a loop whose outermost body writes `G`'s
register a non-`globalThis` value, so the write can precede the guarded read
on a repeat visit), `pre-guard-clobber` (§4 condition 6: the last write to
`G`'s register reaching the guard in flow order is not the `globalThis`
write), `shadowed`, `unsafe-identifier`
(`p` = `"default"`, or containing a `-`), `no-read-after-guard` (leave the
guard), `clobbered-between`, `read-twice`, `guard-in-other-list` (guard and
read must share a statement list; a read that migrated into a nested `if` body
is refused, not chased).

**Lowered generator bodies (visited since 2026-11-10).**
At v84/94/96 a generator (and an `async function`, lowered through one) is
emitted as `return function (...) { switch (__state) ... }`, a `sameFrame`
closure sharing the enclosing frame's registers. `global-access` opts in to
those lists (`Pass.sameFrame`, 00-LADDER section 3.2 "Resumable bodies"):
the store walks of section 4 see writes inside the closure, condition 5
treats the closure body as the outermost loop (it is re-entered per
resume), and condition 6 adds one refusal there -- a guard with **no**
`globalThis` store earlier in the same resume is refused (`pre-guard-clobber`),
because its register was stored by an earlier resume (or is still
`undefined`). Condition 7 carries over unchanged (a resume enters every
list at its start). Hermes loads `globalThis` once in the first resume and
reuses that register in every later one, so those later guards (fixture
310's 3 survivors, the `catch`-arm one among them; fixture 370's
`JSON`/`Number`) stay guarded by design; 98/99 emit native generator bodies
and fold all of them.
The output is independent of the `moduleName` given to `decompile`, which
reaches only the header comment (pinned by
`tests/gate/passes/fix-modulename-dependence.test.ts`).

**Semantic note (must appear in the commit message and `docs/BUGS.md` if a
fixture trips it).** A bare `print` reference throws
`ReferenceError: print is not defined` where the guard threw
`ReferenceError: Property 'print' doesn't exist`. The kind is identical, the
message is not; the harness compares messages. This only differs when the
global is genuinely absent, which no passing fixture exercises — but PL-09
requires PASS with passes on *and* off, so any fixture whose verdict changes is
a hard stop, not a tolerated delta.

**Fixtures (red→green).** `targets: ["19-var-hoisting", "01-if-else-chain",
"02-while-loop"]`, all five versions and `.min`/`.obf`. Unit tests: ≥1 positive,
negatives for a guard whose name differs from the read, a shadowed name, a
non-`globalThis` object, and a register with two `globalThis` stores; a guard+read in a loop
body whose register is clobbered inside that loop and one whose clobber sits
in an enclosing outer loop (both `loop-reentry-clobber`), with positives for a
loop body that never writes the register, a loop write valued `globalThis`
itself, and the straight-line scratch-reuse idiom; for condition 6, a
straight-line pre-guard clobber (AST + a `node:vm` run proving the divergence),
a pre-guard clobber nested inside an `if`, one in an enclosing list, and
`14-nested-try-catch/*.obf` at all five versions end to end, with positives for
a nested pre-guard write valued `globalThis` and for the no-visible-write case
the condition deliberately stays silent about; ≥1 site `check` refuses.

**Corpus metric.** Share of emitted functions containing zero
`" in ` global guards: baseline 0 %, target **100 %** on
`tests/fixtures/constructs/**` at all five versions, and ≥ 95 % on the RN
template bundle. `globalThis.` occurrences fall by ≥ 60 %.

**Estimated size:** ~140 lines across `match/rewrite/check`, ~180 lines of
tests.

## 9. Declared-global reads (`global-var-read`, 2026-12-14)

A separate stage-B rung, `src/passes/global-var-read/`, folds the other
global read shape: `GetById(globalObject, "p")`, printed `globalThis.p` or
`rG.p` after `rG = globalThis` (the `GetGlobalObject` lowering, unmarked:
a `global: true` `globalThis` is a *property* read user code may reassign,
constructs/1832), to the bare `p` when the module's global code executes
`DeclareGlobalVar "p"` (`ModuleView.globalVarDeclared`). hermesc emits this
non-throwing `GetById` precisely for names it knows are declared globals, so
the bare read is the source form. Safe because a `var`-declared global is a
non-configurable global property from global declaration instantiation on,
before any function of the script can run (the bare read cannot throw where
the member read returned `undefined`), and a global lexical `p` alongside it
is impossible (an early error in one script; across scripts the second
script's declaration instantiation throws before its code runs; hermesc
compiles a top-level `let`/`const` to an environment slot anyway). Nothing
may capture the bare name: the function's own declared and synthetic names
(`isShadowed`) and the bytecode names of the function and every function
that transitively creates it (`ModuleView.enclosingFunctionNames`, the env
graph's closure creation sites; the emitter may print one as a binding
name, constructs/1831) refuse; `with` does not exist in Hermes bytecode.
A function whose own frame contains a direct `eval(...)` (nested functions
excluded: their eval scopes to them) folds nothing (`hasDirectEval`): in a JS
engine a sloppy direct eval may declare a local `p` that a bare read would see.
`rG` must hold the global object at the read (a same-list `rG = globalThis`
with no write between, or its only write a top-level store that precedes the
read's statement). Only reads fold: assignment targets, `delete` operands,
`incdec` sites, tagged-template tags and a method callee `G.p(...)` (its
`this` is the global object) keep their form; a `(0, G.p)(...)` callee
becomes `p(...)`, which also calls with `this` undefined. Residual: a host
property `p` that already existed (configurable) before `var p` stays
configurable, and user code that deletes it would make the bare read throw;
the emitter's own `DeclareGlobalVar` lowering (a plain store) already
differs from the bytecode on `delete` of such a name. Fixtures 1830-1833.

**Functions the module can name (gvr-fix-1221).** `enclosingFunctionNames`
also returns the bytecode name of every function created by a function on
that chain, when no other function in the module shares the name. Such a
function is what `fn-naming` prints as a declaration in the creator's scope
(`function plain(...)`, then `globalThis.plain = plain`). A bare `plain` read
anywhere under that scope would resolve to the local declaration, not the
global, so `fn-naming` refused the rename (`captures-free-name`, correctly: a
later `plain = other` would otherwise be lost) and fell back to the name-only
form `var _fn2 = {plain: function ...}.plain`. Folding that one read was
never worth losing the declaration, so the read keeps `globalThis.plain` and
other declared globals still fold (constructs 610, 1830). A name shared by two
functions is left out of the set, since `fn-naming`'s duplicate-name rule
never binds it (constructs 1831, 1832 keep their folds). The shadowing
helpers `declaredNames`/`isShadowed` are framework (`src/passes/ast-scope.ts`,
via `../ast.ts`), shared with `global-access` without a cross-pass import
(D12a).
