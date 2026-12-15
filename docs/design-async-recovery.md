# Design: recovering v>=97 lowered async functions (`await` back from the state machine)

Status 2026-12-14 (hub-asyncrec-1214): design + prototype. Owner: passes lane.
Related: spec 25 (`docs/specs/passes/25-yield-async-recovery.md`, `async-recovery`),
spec 37 (`docs/specs/passes/37-gen-lowered.md`, the lowered-generator analysis and
rebuild), BUGS export-boot L1 (the async shell, row "A zero-yield generator stays a
plain function"), catalogue rows 18 and 19.

## 1. Problem

From HBC v97 hermesc lowers generators in the compiler (`LowerGeneratorFunction`).
An `async function` is itself lowered to a generator plus the `spawnAsync`
driver at every version, so at v98/v99 an async function becomes **three**
bytecode functions: the stub (calls the driver), the generator factory
(`CreateGenerator`), and the body (a resumable state machine over env slots).

Today hbc2js prints that as the BUGS export-boot L1 shell:

```js
async function withParams(a1, a2) {
  function* _fn9(_e1_0, _e1_1) {
    let _e1_2, _e1_3, _e1_4, _e4_0, _e4_1;
    function _fn12(a1, a2) { /* ~200 lines: trap, completed block, dispatch, __pc, catch-all */ }
    let r0 = 0; _e1_3 = r0; _e1_4 = r0;
    return yield* __hbc_makeGeneratorLowered(_fn12);
  }
  return await __hbc_b_spawnAsync(_fn9, this, __hbc_arguments(arguments));
}
```

Correct, but unreadable (fixture 27 `sequence`: 9 source lines become ~170) and
the outer `return await <driver promise>` settles a microtask later than the
original (the residual noted in BUGS export-boot L1; hunt11-1214 has a
`.drive()` workaround for the ordering only).

## 2. The lowering, measured (probe `withParams`, v96 vs v99)

Source:

```js
async function withParams(a, b) { const x = await v(a); print('wp', x, b); return x + b; }
```

**v96** (VM-level generator: the existing `yield-recovery` path works):

```
function #2 "withParams"  params=3
  ReifyArguments r0 ; GetBuiltinClosure r2, b52 "spawnAsync"
  CreateGeneratorClosure r1, r0, f3 ; LoadThisNS r0 ; Call4 r0, r2, r4, r1, r0, r3 ; Ret r0
function #3 "?anon_0_withParams"  CreateGenerator r0, r0, f4 ; Ret r0
function #4 "?anon_0_?anon_0_withParams"
  StartGenerator ; LoadParam r2, 2 ; ResumeGenerator r0, r1 ; JmpTrue L3, r1
  ... Call2 r1, r4, r5, r1 (v(a)) ; SaveGenerator L1 ; Ret r1
L1: ResumeGenerator r1, r4 ; JmpTrue L2, r4 ; ... CompleteGenerator ; Ret r2
```

**v99** (compiler-lowered): the stub is the same (`b58 "spawnAsync"`, plain
`CreateClosure` for the factory), the factory stores parameters and two role
slots into a fresh env and does `CreateGenerator`, and the body is the
state machine:

```
function #9 "?anon_0_withParams"  params=3
  CreateFunctionEnvironment r1, 5
  LoadParam r2, 1 ; StoreToEnvironment r1, 0, r2      ; a -> slot 0
  LoadParam r2, 2 ; StoreToEnvironment r1, 1, r2      ; b -> slot 1
  LoadConstZero r0 ; StoreNPToEnvironment r1, 3, r0   ; index  = 0
  StoreNPToEnvironment r1, 4, r0                      ; status = 0
  CreateGenerator r1, r1, f12 ; Ret r1
function #12 "?anon_0_withParams"  params=3 flags=exc   (5 try ranges, one catch-all)
  LoadFromEnvironment r0, r1, 4 ; JStrictEqualLong L10, r0, 2      ; S2 re-entrancy trap
  LoadParam r0, 2 (value) ; LoadParam r3, 1 (action)
  JStrictEqualLong L7, r5, 3                                        ; S3 completed
  StoreNPToEnvironment r1, 4, 2 ; LoadFromEnvironment r7, r1, 3     ; S4 status=2, dispatch on index
  JStrictEqual L3, 0, r7
  ... state 1: JStrictEqual L2, action, 1 (throw) ; JStrictEqual L1, action, 2 (return)
      next: print('wp', x, b) ; Add ; status = 3 ; {value, done: true} ; Ret   ; S7
L3: state 0: ... Call2 v(a) ; index = 1 ; status = 1 ; {value, done:false} ; Ret ; S6
```

The S1-S10 vocabulary is spec 37 section 2's; nothing in an async body differs
from a generator body. The facts that matter for async:

* The factory's parameters are the async function's (the stub hands the
  driver its own `arguments`; the factory binds them to env slots `_e1_0`,
  `_e1_1`).
* The generator object is created inside the driver and never escapes it:
  `spawnAsync` calls only `gen.next(v)` and `gen.throw(e)`. **`.return()` is
  never called**, so every S5 return branch is dead in an async group.
* Each `yield v` is an `await v`: the driver resumes with `next(result)` on
  fulfilment, `throw(reason)` on rejection; completion resolves, a throw
  rejects.

## 3. Two designs

### A. Compose through `gen-lowered` (spec 37 section 7)

Register spec 37's `gen-lowered` rung for every v>=97 generator. It turns the
factory floor shell into a real `function*` with `yield`; `async-recovery`
then runs unchanged (its v<=96 path: every `yield` becomes `await`).

* + One rebuild for generators and async functions; no async-specific code.
* - Blocked on spec 37's whole landing: handler slots (step 3, needs the C3
  finally-duplication proof because a *generator's* `.return()` is
  observable), `yield*` (step 5), locals (step 7), the A1-A3 tests and the
  integration-window evidence run. Registering it partially changes every
  v98/v99 generator in every bundle at once.
* - It proves more than async needs: C3 exists only because of `.return()`,
  which the async driver never calls.

### B. An async-scoped use of the spec 37 analysis inside `async-recovery` (chosen)

`async-recovery` already owns the site (the stub, the single factory, the
driver call, R-A1..R-A3). When the factory is the spec 37 floor shell, it
calls spec 37's pure `analyseLowered` + `rebuildLowered` on it itself (they
are pure functions, already tested on 900-906), checks the async-only
obligations below, and turns each rebuilt `yield` into `await`. Any refusal
keeps today's async shell.

* + Ships now, for exactly the async groups the rebuild proves; no
  generator output changes.
* + The async context gives a stronger exactness argument (no `.return()`,
  generator object unobservable), so later steps (try/catch around `await`)
  need no C3 proof.
* - Two consumers of the spec 37 analysis until `gen-lowered` registers; then
  this branch becomes dead code for groups `gen-lowered` already recovered
  (the factory is no longer the floor shell, `findLoweredBody` returns null)
  and can be deleted or kept for the async-only shapes (try around `await`).

**Pick B.** It is the smaller blast radius (only async stubs that the
rebuild fully proves change), it reuses the analysis rather than forking it,
and it converges with A: when `gen-lowered` lands, A's path takes over the
cases it proves and B keeps the ones only the async context can prove.

## 4. Recognition rules (the site and its refusals)

The site is `async-recovery`'s (spec 25 section 3.1): a `func` statement whose
body is one factory function, pure register moves and `return
__hbc_b_spawnAsync(F, <own this>, <own arguments>)`; R-A0..R-A3 unchanged.
Then (`src/passes/async-recovery/lowered.ts`):

1. **Provenance (C1).** `findLoweredBody(F)`: F is a `function*` ending in the
   emitter's `return yield* __hbc_makeGeneratorLowered(body)` with `body`
   declared directly in F. Otherwise this module returns `null` and the v<=96
   path runs.
2. **AR-L1 params.** F's parameter count equals the stub's (`Function.length`),
   none has a default or rest.
3. **AR-L2 prologue.** F's own statements are only declarations, directives,
   the body, `let rN = <lit>` and writes of a literal/such register to a role
   slot (status/index/handler/thrown), and the final return. Anything else
   (a `this`/`arguments` spill, a closure, a default-parameter evaluation)
   refuses.
4. **AR-L3 closures (prototype).** No function, class, `iife` or raw node in
   the lowered body.
5. **AR-L5 rebuild.** `analyseLowered(F)` then `rebuildLowered(graph)` succeed
   (spec 37 refusals pass through in the detail: handler slots
   `not-straight-line`, a back edge to state 0 `loop-shape`, path limits...).
6. **AR-L4 frame (C7).** No `this`/`arguments` in the rebuilt statements.
7. **AR-L6 residue.** No role slot, body-function name or body parameter name
   survives; every yield is plain (`yield v`), no `await` already present;
   every `_eN_K` env slot read is declared by F or is one of F's parameters.
8. The driver is `__hbc_b_spawnAsync` (an async generator's
   `makeAsyncIterator` refuses).
9. **AR-L7 handlers** (`lowered-handler`). A body with a handler slot (a
   source `try` around an `await`) is rebuilt only when section 7's
   try structure is proved; any rebuild refusal on such a body is reported
   as AR-L7 and keeps the shell (fixture 1714: a try around `await` inside a
   loop).

## 5. The rewrite

```js
async function <stub name>(<F's params>) {
  <stub directives>
  let <F's declared slots minus role slots minus params>;
  <rebuilt body with every `yield v` replaced by `await v`>
}
```

For the probe (real v99 output of this prototype):

```js
async function withParams(_e1_0, _e1_1) {
  let _e1_2, _e4_0, _e4_1;
  _e1_2 = undefined;
  _e4_0 = _e1_1;
  _e4_1 = undefined;
  _e4_1 = await v(_e1_0);
  print("wp", _e4_1, _e4_0);
  return _e4_1 + _e4_0;
}
```

`check.ts` re-derives the whole function from `before` and compares (spec 25
section 3.4), so the pass framework's equivalence obligations are unchanged;
`checkOneStatementRewrite` adds "parses, no new free name".

## 6. Exactness argument

The rebuilt statement list is, by spec 37 section 3.2/3.3, the unfolding of the
arm graph of the lowered body for the `next` action, with the S5 throw branch
*checked* to be "throw the sent value at this yield, outside any try" and the
return branch checked to be "complete with the sent value, no user code".
Under the driver:

* **Entry.** `spawnAsync` calls F synchronously with the stub's `this` and
  `arguments`, then `gen.next(undefined)` synchronously: user code runs up to
  the first `yield` inside the call, exactly as an async function body runs up
  to its first `await`. F's prologue writes only role slots (AR-L2), so
  binding its parameters directly is the same state.
* **Suspension.** `yield v` -> the driver does `Promise.resolve(v).then(next,
  throw)`; `await v` does `PromiseResolve(%Promise%, v)` then
  `PerformPromiseThen`. For a native promise or a non-thenable both cost one
  job; for a foreign thenable both schedule a `NewPromiseResolveThenableJob`.
* **Resumption.** Fulfilment -> `next(x)`: the yield evaluates to x = `await`
  evaluates to x. Rejection -> `throw(e)`: the S5 throw branch (checked)
  throws e at the yield = `await` throws e at that point. Neither is inside a
  source `try` (a handler slot refuses), so either propagates out.
* **`.return()`** is never called by the driver and the generator object is
  unreachable from user code (R-A3: the factory is referenced only by the
  driver call), so deleting the S5 return branches cannot be observed.
* **Completion.** `return v` -> `{done: true}` -> `resolve(v)`; an async
  function's `return v` resolves its promise with v (same thenable
  adoption). A throw -> `reject(e)` = rejection.
* **Re-entrancy trap (S2)** cannot fire: the driver never calls `next` while
  the body runs (each step is a separate job).
* **Slots to locals.** AR-L3 means no closure observes the env slots, so
  making them `let` locals of one frame is unobservable; the body's own
  per-arm register temporaries are dead at every suspension (spec 37 3.2).

What differs, and is accepted: the shell's `return await <driver promise>`
adds ticks the original does not have; recovery *removes* that residual, so
the recovered output now matches the source program's ordering under Node.
A program that monkeypatches `Promise.prototype.then`/`Promise.resolve` sees
the driver call them and native `await` not; the Hermes VM runs its own
`spawnAsync`, so for such a program the recovered output matches the source
under Node rather than the bytecode under Hermes. This is the same D14 class as
every native-construct recovery (spec 25 at v<=96 already makes it).

**Mixing recovered functions with shells (measured, the one divergence the
prototype hit).** Recovery makes a function tick-exact; the original shell
`return await <driver>` settles one job late. Each alone was "correct-ish",
but a program with one of each reorders their continuations: fixture 28 at
v98/v99 (`guarded` keeps the shell for its try/catch, `unguarded` is
recovered) printed `guarded resolved` one line late, and fixture 1700's
await-less `noAwait` (shell) printed `r6 8` after jobs it precedes in Node.
Fix: this branch merges hunt11-1214's tick-exact shell (`__hbc_b_spawnAsync.drive`
stepped by a native `await` loop, fixture 1100), after which both shapes
settle like the source and every fixture passes. **Recovery must not land
without that shell fix**; the two are one landing.

**Fall back whenever unsure:** every AR-L refusal, every spec 37 refusal, and
any `yield*`/argument-less `yield` returns the export-boot L1 shell, which is
correct by construction.

## 7. try/finally and loops

* **Loops** come from spec 37 section 3.3(c): a state cycle becomes `while
  (true)` with `continue`/`break` stops; a loop with no `await` in it stays
  inside one arm as an ordinary statement list. Recovered by the prototype
  (`loopy`, fixture 1700).
* **try/catch/finally around an `await`** (asyncrec-trycatch-1214, built)
  produces a handler slot (S8): entering a source try writes `handler = v`,
  leaving it writes the enclosing value, and the landing maps `v` to the
  dispatch state of its catch (or of its finally, run as a catch-all that
  rethrows). `analyseLowered(F, {keepHandlerWrites: true})` keeps each
  handler write in the trace at its position, records the landing's value ->
  state map by running the landing once per written value (`landing`), and
  explores those states even when no traced path reaches them (an implicit
  throw); a re-dispatch exit carries `sent`/`origin`. `rebuildLowered(g,
  {asyncHandlers: true})` then: (1) checks every resume arm inside a try
  throws the sent value straight into that try's handler state (C2 variant;
  the S5 return branch is unchecked, `.return()` is never called); (2)
  takes the try nesting from each handler state's first write (it must
  precede everything but non-throwing copies); (3) emits the arms with the
  writes as boundary markers, a user `throw` into a handler as `throw`, and
  turns each `v`-region of one statement list into `try {...} catch
  (_errK) {<handler state K, thrown slot = _errK>}` (a catch that falls out
  of an enclosing try/finally too must be followed by exactly its own rest);
  (4) folds `catch (e) {F; throw e} F` into `finally {F}` when neither side
  jumps and drops a catch tail equal to the code after the try. Exactness:
  every statement between `handler = v` and the next boundary runs inside
  the body's catch-all with the handler slot `v`, so any exception it throws
  (an implicit one, a user `throw`, a rejected `await` resumed by `.throw()`)
  lands in state K with the thrown slot holding it, which is what the
  emitted `catch` does. A boundary changes no value, but the copy
  propagation must not move a statement across it: a register copy of a
  non-register name (a global read, which can throw ReferenceError) is
  written out before the boundary, so it stays on the side where it ran
  (review F1, fixture 1715); only register, sent-value and catch-binding
  copies, which cannot throw, stay sunk across it. Refused (AR-L7): a loop in a body with a handler slot, a
  boundary inside a compound statement or leaving a block that did not enter
  it, an unmapped or ambiguous handler value, a handler state that does not
  leave its try first. A finally holding an `await` keeps the catch+rethrow
  form (its two copies differ by a register copy); output equal either way.
* **try with no await inside it** stays inside one arm and is traced as user
  code; spec 37 notes this as not yet detected, so the prototype relies on the
  rebuild's own refusals there.

## 8. Test plan

* **Fixture 1700-async-lowered-recover** (new construct fixture, all versions):
  straight-line awaits with parameters, an await in an `if`, an await in a
  `for` loop, an await of a rejected promise without try (rejection), an
  await-free async function, and interleaving with sync code; expected.txt
  from Node. Gate equivalence must PASS at every version, and at v98/v99 the
  decompile must contain `await` and no `__hbc_b_spawnAsync` for the covered
  functions.
* **Fixture 1701-async-lowered-fallback**: try/catch around `await`, `this`
  use, a closure inside the body, a default parameter: each must keep the
  shell (and PASS).
* **Unit tests** (`tests/gate/passes/async-recovery-lowered.test.ts`): the
  recovered text of 27 at v99 (no `__hbc_`, three `await`s), the refusal
  reasons of 1701's functions through `recoverLowered`, `null` at v96.
* Existing: `async-recovery.test.ts`, `gen-lowered*.test.ts`, construct
  equivalence 27/28/29/31/395 at v98/v99.
* Integration window (not low-compute): `equiv --hbc` on the v99 VM for
  1700/1701; rn-template boot proof (spec 33) to confirm no new divergence.

## 9. Prototype status (2026-12-14)

Recovered at v98/v99 (fixtures 1700, 27, 28 `unguarded`): straight-line
awaits with parameters, `await` in an `if` arm, `await` in a `for` loop
(spec 37 3.3(c) `while (true)` form), an uncaught rejection at an `await`,
`await` of non-promise values. Refused, shell kept (1700/1701/28): `try`
around `await` (`not-straight-line`, handler slot; recovered since
asyncrec-trycatch-1214, section 7), a closure in the body
(AR-L3), an await-less async function (spec 37 analyse `protocol-shape`: no
dispatch), object-literal async methods (not a `func` statement site). A
default parameter makes `yield-recovery` keep the factory a plain function
(not a `function*` shell), so this rung never sees it. Equivalence: 1700,
1701, 27, 28 reproduce `expected.txt` under Node at v84/94/96/98/99
(`tests/gate/passes/async-recovery-lowered.test.ts`).

Output is readable in structure but keeps hbc2js names (`_e1_0` params,
`_e4_1` locals, leftover `rN` temporaries and dead `x = undefined` slot
initialisers); `var-naming`/`reg-split` run before this rung on the body, so
a follow-up should rerun naming on the recovered function.

## 10. Next steps

1. Done (asyncrec-trycatch-1214): handler slots without C3, fixtures
   1710-1713 recovered, 1714 refused. Left: a try around `await` inside a
   loop (needs the loop rebuild to carry try boundaries), and the `finally`
   fold when the two copies differ only by register copies.
2. Closures in the body (AR-L3): allow function expressions whose captured
   slots are declared by F, keeping slot names.
3. `this`/`arguments` (AR-L2/AR-L4): map the factory's `this` spill back to
   the async function's own `this` (spec 37 C7).
4. Default parameters: the factory evaluates them before `CreateGenerator`,
   i.e. synchronously, which an async function also does; recover as
   parameter initialisers once the prologue is shown pure-or-ordered.
5. When `gen-lowered` registers, drop this branch for the groups it proves.
