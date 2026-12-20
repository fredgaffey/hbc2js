# 37 — `gen-lowered`: the v>=97 lowered generator back to `function*`

Catalogue row 18, ladder §5.2 (hard). Status 2026-12-13: spec + fixtures +
acceptance tests; steps 1-2 (slots, arm graph) built as a pure analysis
(section 3.1) and step 4 for generators without a source `try` around a
yield (sections 3.2-3.3: straight line, forks, user throws, loops), not yet
a registered rung. Fixtures 900-906,
`tests/gate/passes/gen-lowered.test.ts` (A1-A3 and the evidence case `todo`).

## 1. Problem, and what already exists

From bytecode v97 on, hermesc lowers a generator in the compiler
(`LowerGeneratorFunction`) instead of the VM's `StartGenerator`/`SaveGenerator`/
`ResumeGenerator` opcodes. A source `function* f(...)` becomes two functions:

* the **stub** (header kind Generator; the function the source names), which
  initialises the generator's env slots and does `CreateGenerator env, body`;
* the **body**, a plain function `(action, value)` that is a resumable state
  machine over env slots.

What the pipeline does with it today (measured on 23/24/25 and 900-903 at
v98/v99, identical output at both versions apart from the header comment):

* `src/emit/lower.ts` emits `CreateGenerator` as
  `__hbc_makeGeneratorLowered(_fnN)` (spec 05 §7.2, two-hop rule spec 03 §3.4.1).
* `generator-shape.ts` `loweredShell` (BUGS export-boot L1, fixture 395) turns
  the stub into `function* f() { <pure prologue>; return yield*
  __hbc_makeGeneratorLowered(body); }`. This is the **floor**: correct (the
  v99 decompile of 900-903 reproduces `expected.txt` under Node), a real
  `GeneratorFunction`, but the body is still a 100-1300-line state machine.
* `yield-recovery` / `yield-loop` are `versions: v <= 96` and never see it;
  `async-recovery` refuses at >=97 with R-A4 because the inner factory is not a
  recovered `function*` (spec 25 §1.7).
* **Passes already run inside the body.** Unlike the v<=96 `sameFrame` resume
  closure (spec 03 §7, `Pass.sameFrame`, fixture 370), the v>=97 body is its own
  bytecode function, so `emitOne` processes it as an ordinary site: the v99
  output of 23 shows object-literal, param naming and switch-raise S1 applied
  inside it. The 2026-11-10 note "no later pass runs inside lowered bodies"
  applies to the v<=96 closure and is already fixed there; it does not block
  this rung. Consequence: the stage-A passes (`switch-raise`, `if-chain`,
  `finally-dedup`, `try-shape`, `label-clean`) have **already run** on the body
  when this stage-B rung sees it (§2, S4).

## 2. The measured shape (v98 = v99)

Slot names are per function (`_e1_k` in 23 is `_e2_k` in 24's `g2`); the
matcher must find each slot by **role**, never by index. Four roles:

| role | found from | values |
|---|---|---|
| `status` | the slot compared to `2` in the entry trap (S2) | 0 not started, 1 suspended, 2 executing, 3 completed |
| `index` | the slot read right after `status = 2` and compared in the dispatch (S4) | resume index; 0 = start |
| `handler` | the slot read after the catch-all landing (S8) | 0 = no source handler active; k = dispatch state of the active catch/finally |
| `thrown` | the slot the landing stores `__exc` into (S8) | the exception a source handler receives |

`handler`/`thrown` exist only when the source has a `try` around a `yield`
(23 has two slots, 24 `g1` four).

* **S1 stub.** `function* f(params) { let _eX_...; function f(action, value)
  {...}; <slots> = 0; return yield* __hbc_makeGeneratorLowered(f); }` — the
  shell from §1. Parameters live in env slots the body reads (`_e2_0` = `max`
  in 23 `counter`).
* **S2 entry trap.** `r = status; if (r === 2) { status = 3;
  __hbc_b_throwTypeError("Generator functions may not be called on executing
  generators"); }` then `value = arguments[1]; action = arguments[0]` (or the
  first param name, `a1`, when the body declares one).
* **S3 completed block.** `if (status === 3) { if (action === 1) throw value;
  if (action === 2) return {value: value, done: true}; return {value:
  undefined, done: true}; }`.
* **S4 dispatch.** `status = 2; idx = index;` then either a `JStrictEqual`
  chain `if (k === idx) ... else ...` nested in per-arm `try` regions (23), or,
  where hermesc emitted a jump table, a `switch (idx) { case k: ... default: }`
  already raised by stage-A `switch-raise` S1 (24 `g1`). The matcher accepts
  both and nothing else.
* **S5 arm prologue** (every resume state): `if (action === 1) { status = 3;
  throw value; }` / `if (action === 2) { <finally bodies on the path>; status =
  3; return {value: value, done: true}; }` / fall-through = `.next(value)`.
  Arm 0's fall-through is the function's start.
* **S6 suspension.** `index = j; status = 1; return {value: v, done: false};`
  — a `yield v` whose continuation is arm `j`'s fall-through, where `value` is
  the yield expression's result.
* **S7 completion.** `status = 3; return {value: v, done: true};`
* **S8 catch-all and source handlers.** The whole dispatch is inside
  `L: { try {...} catch (e) { __exc = e; break L; } }` (one emitted `try` per
  dispatch level, `__pc` range guards from `planTries`). After `L`: either
  `status = 3; throw __exc` (no source handler) or `thrown = __exc; if (handler
  === 0) { status = 3; throw thrown; } index = handler; continue;` inside a
  `while (true)` around the dispatch. **A source `try` is therefore not a
  bytecode try region**: entering it stores `handler = k`, leaving it (into
  its `finally`) stores `handler = 0`, and the catch/finally body is dispatch
  state `k` reading `thrown`.
* **S9 `finally` duplication.** A `.return()` resumed at a yield inside
  `try/finally` runs the `finally` body inline in that arm's S5 return branch
  (24 `g1`: the `print` of the finally appears in every arm and in state 1).
* **S10 `yield*`.** An inlined delegation loop: `GetIterator` via
  `Symbol.iterator`, the iterator and its `next` spilled to env slots across
  the suspension, `__hbc_b_ensureObject(r, "iterator.next() did not return an
  object")` (and the `.return()`/`.throw()` variants), `__hbc_b_getMethod` for
  `throw`/`return`, and `"yield* delegate must have a .throw() method"`. Its
  completion value is the `yield*` expression's result (902 `r=iret`).
* **Locals across yields** live in env slots (`_e3_0` = `x` in 23, `_e4_1` =
  `i`); locals that do not cross a yield stay registers.

## 3. Choice

A **stage-B rung** `gen-lowered`, `versions: v >= 97`, site = the stub
`function*` statement carrying the §1 shell (the same site `yield-recovery`
uses, reached through `generator-shape.ts` so the two rungs share F1/F25-1
framework and the `{k:"yield"}` node).

```
gen-lowered: { stage: "B", catalogue: [18],
               after:  ["expr-rebuild", "global-access", "call-shape"],
               before: ["fn-naming", "reg-split", "var-naming", "switch-chain",
                        "try-clean", "async-recovery"],
               versions: (v) => v >= 97 }
```

`async-recovery` gains `after: ["gen-lowered"]` in the landing commit
(spec 25 §2 reserved it). Before `reg-split`/`var-naming` for D23 (the rung
moves statement lists between arms); before `try-clean`/`switch-chain` so the
S4/S8 scaffolding is still exact.

Algorithm (one pure analysis, then one replacement of the stub):

1. **Slots.** Match S2/S3 exactly, read `status` from the trap; `index` from
   S4; `handler`/`thrown` from S8. Any extra write to a role slot outside the
   listed positions refuses (R-GL3).
2. **Arm graph.** For each state k: its S5 prologue (three branches, the
   return branch's inlined finally code kept aside), its fall-through segment,
   and the segment's exits: S6 suspensions (edge k -> j labelled `yield v`),
   S7 completions, `index = handler` re-dispatch edges (S8), and plain
   fall-through into the next arm.
3. **Handlers before yields.** Rebuild each source `try` from the handler
   writes: the region is the set of segments executed with `handler = k`
   (a forward dataflow over the arm graph; it must be one value per program
   point, else R-GL4). State k's body is the `catch` (it reads `thrown`) or
   the `finally` (it re-throws `thrown` / resumes the pending completion).
   Emit `try { region } catch (e) { k-body[thrown := e] }` or `try/finally`.
4. **Yields.** Thread from arm 0's fall-through: at each `index = j; status =
   1; return {value: v, done: false}` emit `<sent> = yield v` and continue with
   arm j's fall-through, substituting arm j's `value` reads by `<sent>`. An arm
   reached from more than one suspension, or a back edge, goes through
   `restructureSegments` exactly as `yield-loop` does (spec 29 §3); `while
   (true)` re-dispatch edges are consumed by step 3, never by loop recovery.
5. **`yield*`.** Match S10 as one unit (all three forwarding paths and both
   TypeError messages) and emit `<r> = yield* <iterable>`; a partial match
   refuses the whole generator (R-GL5), never half-recovers it.
   Known divergence until this lands: the v98+ floor form reads the delegate result's `done` twice (fixture `tests/fixtures/pending/1181-yieldstar-done-read-twice`, docs/BUGS.md Open); the fixture moves to `constructs/` with this step.
6. **Delete the protocol.** S2, S3, S7's `status = 3`, every S5 throw/return
   branch, the S8 catch-all, the `__pc`/`__exc` scaffolding and the shell's
   `yield* __hbc_makeGeneratorLowered`. The native generator provides each of
   them; S5's throw branch is exactly "a throw at the yield", the return
   branch exactly "a return at the yield running enclosing finallys", and the
   step-3 check (§5 C3) is what makes deleting the duplicated finally sound.
7. **Locals.** Env slots used only by this body (not by any closure created
   in it, 903 `captures`) become `let` locals of the `function*`; a slot a
   closure captures stays a slot shared with that closure's env (`_eX_k`),
   unchanged.

### 3.1 Steps 1-2 as built (2026-12-13, `src/passes/gen-lowered/analyse.ts`)

`analyseLowered(stub)` is pure and implements C1 (the `return yield*
__hbc_makeGeneratorLowered(f)` shell with `f` declared in the stub), step 1
and step 2; unit tests in `tests/gate/passes/gen-lowered-analyse.test.ts` run
it on v99 decompiles of 900-903 (`gen-lowered-inputs/`, parsed back with
`tests/support/js-to-stmts.ts`). What the real output taught:

* **Templates do not match token for token.** hermesc hoists every constant
  into a register (`let r4 = 2; ... if (r0 === r4)`), mirrors `status` in a
  register (`r2 = r6; _e1_3 = r6`), and the decompile repeats the dispatch
  prologue in 901. Step 2 is therefore a **symbolic execution**, once per
  (state k, action next/throw/return): registers and role slots carry small
  abstract values (numbers, action, sent value, caught exception), so `k ===
  idx`, `action === 1`, the `__pc` range guards of the emitted `try`s and a
  raised `switch (idx)` all fold to constants and the === chain and the switch
  are one code path; a non-protocol test forks and is recorded as a condition.
* **S8 is a chain, not `index = handler`.** The landing maps handler values to
  dispatch states (`if (0 === h) throw; if (1 === h) index = 1; if (2 === h)
  index = 4; index = 7`), and `thrown` may be absent with a handler present
  (901 `override`: a `finally` that overrides never reads the exception).
* **The handler value is a forward dataflow** from the stub's initial write
  (0) along suspension and re-dispatch edges, done during state exploration;
  a state reached with two values refuses `handler-ambiguous` (R-GL4). With
  it, each resume state's throw branch is a single exit: 901 `g` throws at
  yield 2 -> state 7 (inner catch), at yield 3 -> 4 (inner finally), at yield 1
  -> 1 (outer finally).
* **Handler states have no S5 prologue**: their three actions take the same
  path (`Arm.prologue === false`), which is how states 1/4/7 of 901 `g` are
  told from resume states without a separate pattern.
* The look-alike 903 `makeIter` fails C1 and, analysed without provenance,
  S2 (its trap throws `new TypeError`, not `__hbc_b_throwTypeError`).
* The S2 trap's message may reach `__hbc_b_throwTypeError` through a
  register the trap block loads first (905 `guard` at v99: `r10 = "...";
  __hbc_b_throwTypeError(r10)`); both forms are accepted.
* Each recorded condition carries `at`, its index in the full trace (`pre`
  then `trace`; the statement objects are shared between the paths of one
  arm), and `multi` for a `switch` dispatch; a `throw` exit carries `origin`,
  the operand and trace index of the first `throw` of the exception (kept
  through the emitted catch/rethrows via the caught-exception value).
* A source loop with no yield inside one arm is traced whole; one that
  returns/throws/leaves to an outer label refuses `loop-shape` for now.

### 3.2 Step 4 for straight-line generators, as built (`rebuild.ts`)

`rebuildStraightLine(graph)` is pure and returns the `function*` body or a
refusal; it covers generators with no handler slot (no source `try` around a
yield, so no step 3), no fork inside a resume arm, no back edge and no
`yield*`. Each arm's next path (`ArmPath.pre`, the entry/dispatch prologue,
then `trace`) is split by forward copy propagation: a register assigned a
pure operand (literal, identifier, `arguments[1]`/value parameter, the
action) is dropped and substituted into later reads; before a write to a
name the operand reads, or before any impure statement when it reads a slot
or global, it is materialised (`r = operand;`) only if still live on the
path; effect-free dead register writes (the `{value, done}` result objects)
go; a register computed by the last kept statement folds into the exit. The
**proof obligation** that dropped code is invisible: dropped writes target
only registers (dead at every return of the body, i.e. at each suspension)
or role slots/`__pc` (a kept statement reading a role slot refuses R-GL3;
`this`/`arguments` R-GL6), and every use was replaced by an operand that
denotes the same value there. S5 is checked, not assumed: per arm the throw
branch must drop to a throw of the sent value (`Exit.throw.sent`, followed
through the emitted catch-alls) and the return branch to `return {value:
<sent>, done: true}`, with no user statement (R-GL2) — exactly what a native
generator does at a yield outside any try. A suspension `yield v` threads
into arm j: if arm j's first kept statement is `X = <sent>` and that is its
only sent read, the pair becomes `X = yield v` (900: `_e5_0 = yield _e1_0`);
no sent read gives `yield v;`; otherwise `__sentJ = yield v`. `complete`
becomes `return v`. A handler slot refuses `not-straight-line` (901, 902). Tested in `tests/gate/passes/gen-lowered-rebuild.test.ts`: the
rebuilt 900 `steps`, wrapped with its stub's parameters and non-role slots,
reproduces the fixture's next/throw/return interleavings under `node:vm`.

### 3.3 Forks, user throws and back edges, as built (`rebuild.ts`)

`rebuildLowered(graph)` (`rebuildStraightLine` is kept as an alias) extends
3.2 to every generator without a handler slot or `yield*`. Tests in
`gen-lowered-rebuild.test.ts` rebuild every generator of fixtures 904-906
from their v99 decompiles and run them with the fixture's own driver under
`node:vm` against the whole `expected.txt` (no Hermes).

* **(a) Forks.** An arm's next paths become a decision tree: they share
  their trace (by statement identity, checked) up to the `at` of their first
  differing condition, where the source `if` is rebuilt as `if (test)`, the
  taken side first; paths that fork at different points or on a `switch`
  refuse `not-straight-line`. Copy propagation (3.2) runs over the tree: the
  map flows from a node into both children, liveness is the union over the
  continuations, an impure test first materialises what it could change.
  Two copies of an arm's tail (a source `?:` with no yield in it) are
  hoisted back after the `if` when structurally equal: the same text runs in
  the same order either way. When the leaves suspend to two or more states
  (or several leaves to one state), the **join** is the first state, breadth
  first from one target, that every target reaches; the tree is emitted with
  a `fall` stop at the join, then the join state once after it (904
  `branchy`: `yield "neg1"; yield "neg2"` on one side, `yield "pos"` on the
  other, `yield "join:" + x` after). Continuations that never meet are
  emitted inside their branch and end on their own (904 `forkEnd`).
* **(b) User throws.** A next path ending in a throw is rebuilt as `throw
  <origin>`, the first throw's operand, with the path truncated there; the
  statements after it (the emitted catch and landing up to its rethrow) must
  be register copies, else `protocol-shape`. Proof: the landing only sets
  status 3 (completed) and rethrows the same value, which is what a native
  generator does when its body throws outside any try; later calls then see
  `{done: true}` (905).
* **(c) Back edges.** A state that reaches itself along suspension edges
  without passing a stop is a loop **header**: its loop states are those it
  reaches that reach it back; it is emitted as `while (true) { X = yield
  __yK; ... }` with a `continue` stop at itself and a `break` stop at the
  join of the loop's exits (other exits are emitted inline and end, or break
  to it); the state after the loop follows the `while`. A transfer to a stop
  assigns the pending yield operand to the stop's temp, then
  `continue`/`break`/falls off the tree (labelled only from a deeper loop; a
  `fall` from inside a loop is `break` to a label on the tree). Proof that
  the temps are exact: every assignment of a temp is followed by its `yield`
  with nothing evaluated in between, so a temp whose assignments all carry
  the same operand is replaced by it (906 `counterLoop`: `_e5_3 = yield
  _e5_2` at the loop head). `yield-loop`'s `restructureSegments` is not
  reused: it restructures flat segments of one function's control flow,
  while here the cycles are between arms of the state graph and are closed
  directly with the stops. A source loop with no yield at its head is
  entered at two yields (906 `nested`, a zero-trip inner loop goes straight
  to `row`), so its state cycle has two entries and one inner loop is
  emitted twice: correct, not minimal. Emission duplicates are capped (8
  per arm, `path-limit`); a back edge to the start state refuses
  `loop-shape`.

Every transfer lands on the code of its target state with the pending yield
operand, so the rebuilt body is the unfolding of the arm graph: the
emission adds structure only by `if`, `while (true)`, labelled blocks and
these jumps. Left for later steps: handler slots (step 3), `yield*`,
tail-merging duplicated loop bodies, and a source `try` with no yield inside
one arm (the trace flattens it today; not yet detected).

## 4. Rejected alternatives

* **Rewrite the body in place and keep the helper** (`__hbc_makeGeneratorLowered`
  around a nicer state machine): no readability win; still 3x the lines.
* **Re-lift at the IR (CFG) level before emission**, re-creating virtual
  `SaveGenerator`/`ResumeGenerator` so the v<=96 path does the work: the
  v<=96 path relies on VM-level frame save/restore and has no notion of the
  handler slot; S8/S9 would need a CFG rewrite of try regions, which spec 03
  does not support. Rejected for D9 ("two eras, two front-ends").
* **Recognise `yield*` and `try` heuristically by string literals alone**:
  903 shows the message strings are user-writable; provenance (the emitter's
  `CreateGenerator` site, §5 C1) is required.
* **Keep the duplicated `finally` code at each return arm** (emit `try {
  yield } finally` but also keep the arm copies): double execution on
  `.return()` (901 `return@2` would log `inner finally` twice).

## 5. Checker obligations

* **C1 provenance.** The body is the `CreateGenerator` operand of the stub
  (the emitter's `__hbc_makeGeneratorLowered(_fnN)` call, set by
  `src/emit/lower.ts` only); a hand-written function with the same protocol
  (903 `makeIter`) never has it.
* **C2 protocol exactness.** S2/S3/S5/S7 match the templates token for token,
  modulo register names; the status values written are exactly
  `{1 at suspensions, 2 at dispatch, 3 at completion/throw}`.
* **C3 finally equivalence.** For each S5 return branch at state k, the
  deleted inline code equals (after register renaming) the concatenation of
  the `finally` bodies step 3 placed around the yield of k, innermost first,
  and nothing else.
* **C4 sent-value use.** In each arm, `value` is read only in the S5 branches
  and as the sent value; it is not live into another arm except through the
  substitution.
* **C5 single exit per suspension.** Every `return {value, done:false}` is
  preceded by exactly one `index = j` with j a constant state, and every
  constant j names an arm.
* **C6 environment.** No closure created inside the body reads or writes a
  role slot; deleting a role slot is sound only then.
* **C7 `this`/`arguments`.** `this` and `arguments` in the body refer to the
  body's own frame (action/value). The stub's are carried through slots;
  recovery maps them back to the `function*`'s own `this`/`arguments` only
  when the stub stored them (900 `o.m`), else refuses R-GL6.

## 6. Refusals (each a counted `abandoned` reason)

| id | reason | when |
|---|---|---|
| R-GL1 | `no-provenance` | not the `CreateGenerator` operand of a `function*` shell (903 `makeIter`) |
| R-GL2 | `protocol-shape` | S2/S3/S5/S7 not exact (C2) |
| R-GL3 | `role-slot-escape` | a role slot written outside its positions, or captured (C6) |
| R-GL4 | `handler-ambiguous` | two handler values reach one point, or a region is not nested (step 3) |
| R-GL5 | `delegate-shape` | S10 only partially matched |
| R-GL6 | `frame-escape` | `this`/`arguments` use not mappable (C7) |
| R-GL7 | `finally-mismatch` | C3 fails |
| R-GL8 | `loop-shape` | a back edge to the start state, or a user loop inside one arm that returns/throws/leaves to an outer label (section 3.3 (c)) |

A refusal keeps the §1 floor, which is correct by construction.

## 7. What `async-recovery` gets

At v>=97 an `async function` is `spawnAsync(stub)` around a lowered generator
whose `yield`s are the `await`s. Once this rung yields a `function*`,
`async-recovery`'s R-A4 no longer fires and it needs no v>=97 code of its own;
27/28 at v98/v99 are its acceptance cases, not this spec's.

Prototype 2026-12-14 (hub-asyncrec-1214, `docs/design-async-recovery.md`):
before this rung registers, `async-recovery` calls `analyseLowered` +
`rebuildLowered` itself on the floor-shell factory of an async group
(`src/passes/async-recovery/lowered.ts`), since the async driver never calls
`.return()`; every refusal keeps the shell.

## 8. Evidence plan

* **Shapes:** 23/24/25 and 900-903 decompiled at v98 and v99 (done for §2;
  identical at both versions).
* **Oracle agreement:** 900-903 `expected.txt` from Node equals the Hermes
  v98 and v99 VM output (checked 2026-12-13), so the interleavings are the
  engine's, not Node's.
* **Interleavings** (the ladder's `.next/.throw/.return` evidence): 900 drives
  `next`/`throw`/`return` before start, at each yield, and after completion;
  901 returns and throws at all five resume points, including a yield inside
  `finally` and a `finally` that overrides the completion; 902 throws and
  returns through `yield*` into a delegate with a `finally`, and through a
  delegate with no `throw()`/`return()`. The landing runs these with
  `equiv --hbc` on the v99 VM against the recovered output (the todo evidence
  case in the test file) — an integration-window job, not low-compute.
* **Reach:** arm-count / try-nesting histogram of lowered generators in a v99
  bundle, recorded in the landing report.

## 9. Acceptance tests (`tests/gate/passes/gen-lowered.test.ts`)

* **A1** (todo): every v98/v99 generator in 900-903 and 23-25 is a
  `function*`; no `__hbc_makeGeneratorLowered`, no re-entrancy trap text.
* **A2** (todo): 901 has its three source `finally` blocks and `yield 5`
  inside one, and no `while (true)` re-dispatch.
* **A3** (todo): 902 has four `yield*` and no delegation TypeError text.
* **A4** (live): 903 `makeIter` stays a plain function with its own
  TypeError text (R-GL1).
* **Floor** (live): today every v99 generator of 900-903 is the `return yield*
  __hbc_makeGeneratorLowered(` shell; the landing commit flips this with A1.
* **v<=96** (live): the helper never appears below 97.
* **Evidence** (todo, integration window): §8 interleavings under `equiv --hbc`.
