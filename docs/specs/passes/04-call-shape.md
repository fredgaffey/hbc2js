# 04 — `call-shape` (stage B, catalogue row **R3**)

Reading list: `src/passes/README.md`, this file.
Depends on `01-framework-fixes.md`; runs after `expr-rebuild` and
`global-access`.

## 1. Purpose

`src/emit/lower.ts` §7.4 routes every call that misses the `GetById`+`CallN`
fast path through `Reflect.apply(callee, thisArg, [args])`, and every `Construct`
through `Reflect.construct`. That is correct (EM-04: never `.bind`, and V8's
TypeError text follows the call shape) but unreadable. This rung restores the
call shapes whose semantics are provably identical.

Before — `19-var-hoisting/v94.hbc` `fn#1`, after `expr-rebuild` +
`global-access`:

```js
Reflect.apply(print, undefined, ["x before declaration:", undefined]);
```

After:

```js
print("x before declaration:", undefined);
```

## 2. Baseline shapes

| Emitted by | Shape |
|---|---|
| `applyCall` (`lower.ts`) | `Reflect.apply(F, T, [a…])` — `T` is `frameArgs[0]`, `undefined` for a plain call |
| `Construct` | `Reflect.construct(C, [a…])` and `Reflect.construct(C, [a…], NT)` |
| `newSites` fast path | already `new C(a…)` — nothing to do |
| `CallBuiltin functionPrototypeCall` | `__hbc_b_functionPrototypeCall(F, T, a…)` |
| `CallBuiltin functionPrototypeApply` | `__hbc_b_functionPrototypeApply(F, T, arr)` |

`Reflect.get` / `Reflect.set` (the `WithReceiver` opcodes) encode a distinct
receiver and are **never** rewritten.

## 3. AST shape the rung owns

May match/rewrite: a `call` expression whose callee is
`member(ident "Reflect", lit "apply"|"construct", computed:false)` or
`ident "__hbc_b_functionPrototypeCall"|"__hbc_b_functionPrototypeApply"`
(matched by name through `isHelperCall`, never by argument position).
**Must not touch:** any other call; a callee expression with side effects
(refuse); the argument array when it is not a literal `k:"array"`.

## 4. Matcher

Site = one statement list `L`; walk its expressions in pre-order and capture the
**first** rewritable call. Common preconditions for every rule:

* the last argument that should be the argument list is literally
  `{k:"array", elements: […]}` — a spread already materialised into an
  identifier means the arity is unknown at print time: refuse (`dynamic-args`);
* no element of that array is itself a `k:"seq"` expression;
* the callee expression `F` is `ident`, or a `member` chain over `ident`/`lit`
  (a `member` read is an effect, but it is the *first* effect in both the old
  and the new form, so the order is preserved). Anything containing a `call`,
  `new`, `assign` or `unary delete` → refuse (`impure-callee`).

**R3a — plain call.** `Reflect.apply(F, T, [a…])` where `T` is the literal
`undefined` (`{k:"lit", text:"undefined"}`) → `F(a…)`.
`T` as an *identifier* is accepted only when it is a register with exactly one
write in `ctx.fnBody` whose value is the literal `undefined` and
`nested === 0`; otherwise refuse (`unproven-this`). Additionally refuse when
`F` is a `member` (that would silently change the receiver from `undefined` to
the member's object): a `member` callee only goes through R3b.

**R3a any-callee (rtclass-1213 cause B, fixture 921).** R3a alone is exempt
from the §4 `ident`/member-chain callee precondition: once `T` is proven
undefined, any callee that is not a `member` (R3b/R3f own those), not an
optional chain (`f?.()`, `a?.b`, `a?.b()`: appending `(a…)` would extend the
chain, so a nullish base would short-circuit to `undefined` where
`Reflect.apply` throws) and not a bare `eval` identifier (`eval(s)` would be a
*direct* eval) fuses to `F(a…)`, e.g. `g(a)(b)` or Metro's `r(d[1])(x)`. The
evaluation order is unchanged: `Reflect.apply(F, T, [a…])` reads `Reflect`
and `.apply`, then evaluates `F`, then `T` (a literal or register, no
effect), then the args, then calls; `F(a…)` evaluates `F`, then the args, then
calls. The only effects removed are the `Reflect`/`.apply` reads every R3a
rewrite already removes, and `F` is the same node, evaluated once. The printer
parenthesises the callee by precedence (`(0, f)(b)`, `(c ? f : g)(b)`, `(r1 =
f)(b)`, `(function () {}(b))` at statement start; `new G()(b)` needs none, since
`new` always prints its argument list). R3j/R3l keep the `ident` requirement.
Before this, 95 rn-template-0.72 functions kept a `Reflect.apply` whose
recompile read the global, built an array and called `apply`.

**R3b — method call.** `Reflect.apply(member(O, P, c), R, [a…])` where `O` and
`R` are *the same identifier node* (`ident` name equality; `O` must be an
`ident`, not a nested member) → `O.P(a…)` / `O[P](a…)` per `c`. Requiring an
identifier is what makes evaluating `O` twice free.

**R3c — construct.** `Reflect.construct(C, [a…])` → `new C(a…)`. With a third
argument `NT`, rewrite only when `NT` is syntactically identical to `C`
(`new.target === C`, i.e. an ordinary `new`); otherwise refuse
(`explicit-new-target`). In that 3-argument form the baseline evaluates `C`
*twice* (once as the target, once as the new-target) while `new C(a…)`
evaluates it *once*, so the fold is additionally sound only when `C` is an
`ident` (a register/identifier is free to re-evaluate); a member `C`
(`a.b`) could carry a getter/Proxy that would fire once instead of twice —
refuse (`duplicated-construct-callee`). This case is not reachable from the
current emitter but the guard is load-bearing
against future emitter changes.

**R3d — `Function.prototype` helpers.**
`__hbc_b_functionPrototypeCall(F, T, a…)` → `F.call(T, a…)`;
`__hbc_b_functionPrototypeApply(F, T, arr)` → `F.apply(T, arr)`. Here `arr` may
be any expression — `.apply` takes it as a value, so no array literal is needed.
`F` must satisfy the `impure-callee` rule above. Fewer than two arguments →
refuse (`helper-arity`).

**R3f — receiverless member call** (added 2026-11-09, round-trip review
`passes-roundtrip-global`). `Reflect.apply(member(O, P, c), T, [a…])` where `T`
passes R3a's undefined proof → `(0, O.P)(a…)` (a `seq` callee). This is
Babel's interop call, `(0, _mod.default)(x)`, and it was the one shape R3a/R3b
left as a real `Reflect.apply`: the old `member-callee-with-undefined-this`
refusal was right that `O.P(a…)` would change `this`, but the sequence form
does not — a parenthesised comma expression yields a plain value, so the call
gets `this === undefined`, exactly as the bytecode did. Effect order is
unchanged (`O.P` read, then the arguments, then the call); a non-callable
`O.P` still throws `TypeError`, with hermesc's call-site message instead of
`Reflect.apply`'s, the same caveat R3a already carries. `hermesc -O` compiles
`(0, O.P)(a…)` to `GetById` + `LoadConst undefined` + `CallN`, the original
instruction sequence; on react-navigation-example (v98) the leftover
`Reflect.apply` was the largest sub-cause of the `diff:*/GetGlobalObject`
buckets. Fixture `160-receiverless-member-call` (with the plain method call
`ns.fn(x)` as its negative twin), test
`tests/gate/passes/call-shape-receiverless.test.ts`. The checker additionally
asserts the callee is exactly `(0, F)` over the source's own `F` node.

**R3h — every write `undefined`** (added 2026-11-09, round-trip review
`passes-roundtrip-this`). R3a/R3f's register proof is widened from "exactly
one write, `undefined`" to "at least one write, and every write anywhere in
the frame is the literal `undefined`". hermesc loads `undefined` into the
`this` register once per path that reaches a call (two branches each ending
in `return fn(e, n)`), so the decompiled function writes it two or three
times. The write census is a generic walk of every field: `r = v` at any
expression depth and `let r = v` contribute `v`, a bare `let r;` is a write
of `undefined`, and the register as a for-in/for-of target, a catch
parameter, a destructuring target (or any other string field naming it)
refuses outright. That walk also closes a gap in the old proof, which counted
only statement-level stores and so accepted a register whose second write was
a for-in target. A nested `func` is a separate register frame (unchanged).

**R3i — local reaching write.** A register reused for scratch elsewhere is
still proven at one call when, in the call's own statement list, the nearest
earlier statement that writes it at all is exactly `r = undefined`, no
statement between writes it at any depth, and the call statement writes it
nowhere except as its own top-level assignment target (`r = Reflect.apply(f,
r, …)`, whose store happens after the call). Sound because a statement list
is entered only at its head and runs in order — JS has no goto; `break`
leaves a whole labelled statement, `continue` re-enters a loop at its head —
so reaching statement *i* means completing statements *k…i−1*. No such write
in the call's own list → refuse (the enclosing list is not consulted). The
two proofs feed R3a and R3f alike; `check` re-derives them from `before` with
the same site position. Fixture `190-undefined-receiver-rewritten` (negative
twin `mixed`: a method call on one path keeps its receiver), test
`tests/gate/passes/call-shape-undefined-receiver.test.ts`.

**R3k — late rerun after `reg-split`** (added 2026-11-30). hermesc reuses a `this` register for scratch values elsewhere in the frame (a loop body's `c.n % 2` lands in the register an `undefined` receiver occupies two statements later), and before `reg-split` that one register name spans every live range, so R3h's census sees a non-`undefined` write and R3i finds no reaching `r = undefined` in the call's own list: `unproven-this`, the call stays `Reflect.apply(f, rN, [...])`. The stage-B registry entry `call-shape-late` (`rerunOf: "call-shape"` in `src/passes/registry.ts`, D12a rerun note, no directory of its own) registers `after: [call-shape, reg-split]`, `before: [web-dead-store, var-naming]` and reuses this rung's `match`, `rewrite` and `check` unchanged: after the split each web has its own name, so the same census is exact for the call's own live range. No new rule; sound because the census still reads every write of the name (D23's late-rerun exception). Fixture `660-call-shape-late` (reproduces at v84/v94/v96; v98+ already fold), test `tests/gate/passes/call-shape-late.test.ts`. Measured (`Reflect.apply` in output): rn-template 1147 → 375, react-navigation 4374 → 3652.

**Cost of the R3h/R3i write proofs** (2026-11-10). Both proofs read only
three facts per register — written some non-value way (for-in/for-of target,
catch parameter, any other string field naming it), the number of plain
writes, and how many of those are not `undefined` — and those facts add up
over a statement list. So they are summarised once per stage-B node for
every register at once (memoised on node identity: the trees are immutable,
a rewrite rebuilds only the spine) and folded per list identity, instead of
re-walking the function body per call site (Θ(sites × body) before). The one
register-dependent branch of the walk, an `init` naming the register (only
its `value` is visited), is reproduced by walking the other fields with that
name excluded. The original walk stays as the test oracle;
`tests/gate/passes/call-shape-register-writes.test.ts` checks the facts and
both verdicts against it on every construct fixture (rn-template on the
sweep tier) and bounds the walk's node visits linearly in the site count.

**R3j — a this-free env-slot callee** (2026-11-30). hermesc v98 passes a
junk `this` (`LoadConstZero`) when it knows the callee closure never reads
`this` (react-navigation-example: over a thousand sites, nearly all over an
env-slot callee `_e<env>_<slot>`). `Reflect.apply(_eN_k, T, [a…])` folds to
`_eN_k(a…)` when `T` is pure (a literal or a register) and the framework
fact `ctx.module.thisFreeSlot(N, k)` holds (`src/analysis/this-free.ts`).
The fact is a whole-module bytecode proof: (1) every store into slot `k` of
env `N` is a resolved `Store*ToEnvironment` access, no unresolved store in
the module names slot index `k`, no view write (`envViewStores`) targets
it, and `N` is not on a creation chain of a function created over several
environments *without* per-site copies (W_AMBIGUOUS_CLOSURE_ENV, or a G2
factory: its accesses land in environments no remap names). A per-site
copy's subtree records its accesses against copy 0's chain and is emitted
once per copy through compositions of `ClosureCopy.envRemap`
(2026-11-30, second round), so every store recorded at environment `E` is
counted against every environment reachable from `E` over the union of all
remap edges -- a superset of the names the store takes in any copy, hence of
the environment instances it can write; (2) at every such store, every instruction in the storing
function that writes the stored register is `CreateClosure` of a this-free
function or `LoadConstUndefined`/`LoadConstEmpty` (an unwritten register is
`undefined` too); (3) a function is this-free when its bytecode has no
`LoadParam 0` (the strict receiver), no `LoadThisNS`/`CoerceThisNS` and no
`DirectEval` (an arrow's lexical `this` is its parent's `LoadParam 0`
stored into an env, so the arrow itself never reads its own receiver).
Soundness: `this` is observable inside the callee only through those
opcodes, so `0` and `undefined` are indistinguishable to it; a slot holding
`undefined`/empty throws the same `TypeError` from `Reflect.apply` and from
a plain call, after the same evaluation of callee and arguments (`T` is
pure, so dropping it drops no effect). Rejected alternative: resolving the
callee from the decompiled text -- an env slot's stores are spread over
other functions' bodies, which a stage-B pass never sees. Not exact under
round trip: hermesc recompiles `_eN_k(a…)` with `LoadConstUndefined`.
`check` re-derives through the same `classifyNode`, which queries the fact
again.

**R3l — a register loaded from a this-free slot** (2026-11-30). hermesc
loads the callee out of its slot before an argument that is itself a call
(`r4 = _e49_1; replace = s.replace(re, " "); Reflect.apply(r4, 0, [replace])`),
so `expr-rebuild` cannot inline the load and R3j's identifier check never
sees the slot. `Reflect.apply(rN, T, [a…])` folds to `rN(a…)` when `T` is
pure, the call statement writes `rN` only as its own top-level target, and
the nearest earlier statement of the call's own list that writes `rN` is
exactly `rN = _eN_k` (or `let rN = _eN_k`) with `thisFreeSlot(N, k)`,
nothing in between writing `rN` -- R3i's local reaching-write argument.
Stores into the slot between the load and the call need no check: the fact
covers every store ever made, so the register holds a this-free closure (or
`undefined`/empty) whichever one it saw. Fixtures `667-this-free-slot-copies`
(R3j through per-site copies) and `668-this-free-slot-register-callee` (R3l),
test `tests/gate/passes/call-shape-this-free-slot.test.ts`. Measured
(`Reflect.apply` in output, both rounds): react-navigation 3421 → 1878.

## 5. Writer

Replace exactly that one `call` node in place; the enclosing statement and every
other expression is untouched. `src/emit/print.ts` owns precedence and
parentheses — never add them. `new C()` with zero arguments prints as `new C()`,
never `new C`.

## 6. Checker

Class: **expression-only** (ladder §4.3). `effectSequence` records a `call`/`new`
as *(callee shape, arg count)*, so R3a…R3d preserve it by construction; `check`
asserts that plus what `rewrite` assumed:

1. `expressionOnlyCheck(before, after)` — the effect sequences must be
   deep-equal, in particular the member read of `O.P` in R3b appears in both;
2. the rewritten node's argument count equals the source array's length;
3. the callee is still `impure`-free (recompute, do not trust match data);
4. R3a: `T` is the literal `undefined`, or its register passes R3h (every
   write in `before` is `undefined`) or R3i (the write reaching the call in
   its own list is `undefined`);
5. R3b: `O` and `R` are the same identifier name in `before`;
6. R3c: no third argument, or the third is syntactically identical to `C` and
   `C` is an `ident` (recomputed via `classifyNode`, same as `match`);
7. `parses` is run once per function by the driver (`01` F1).

## 7. Ordering, refusals, semantics, metrics

**Ordering.** `after: ["expr-rebuild", "global-access"]`, and
`before: ["spread-rest", "optional-chain", "class-recover"]` (batches 3–4):
spread call arguments and optional calls are shapes *of a call*, not of
`Reflect.apply`.

**Refuse (per-site):** `dynamic-args`, `impure-callee`, `unproven-this`,
`member-callee-with-undefined-this` (retired 2026-11-09: R3f now rewrites the
site; the reason name stays in the type for history), `explicit-new-target`,
`duplicated-construct-callee`, `helper-arity`, `reflect-get-set` (never
matched at all).

**D14 / semantics.**
* `Reflect.apply` throws `TypeError: Function.prototype.apply was called on
  undefined` when `F` is not callable; `F(a)` throws `TypeError: F is not a
  function`. The recovered shape is the one the *original source* produced, so
  this moves the output **towards** the ground truth, not away — but it is a
  message change, so any fixture whose verdict moves is a hard stop (PL-09).
* R3b changes nothing about the receiver: `O` is an identifier, evaluated twice
  in the old form and once in the new, with no observable difference.
* `Reflect.construct(C, args, NT)` with `NT !== C` is genuinely not `new C(…)`
  (it changes `new.target` and the prototype the object is created from) —
  hence R3c's refusal.

**Fixtures (red→green).** `targets: ["19-var-hoisting", "01-if-else-chain",
"32-class-basic", "21-iife-closures"]`, all five versions plus `.min`/`.obf`.
Unit tests: ≥1 positive per rule; negatives for a non-literal argument array,
an impure callee (`Reflect.apply(f(), undefined, [])`), a `member` callee with
`undefined` receiver, and `Reflect.construct` with a distinct new-target; ≥1
site `check` refuses.

**Corpus metric.** Share of emitted functions containing zero `Reflect.apply` /
`Reflect.construct`: baseline **0 %**, target **≥ 95 %** over
`tests/fixtures/constructs/**` at all five versions, and ≥ 90 % on the RN
template bundle. Remaining sites must all carry a recorded abandonment reason —
the histogram in the project status is the deliverable, not just the percentage.

**Estimated size:** ~150 lines across `match/rewrite/check`, ~200 lines of
tests.

*(There is no section 8: it was never written, and the numbering is kept so that the `section 9`/`section 10` anchors cited from code comments and other docs stay valid.)*

## 9. R3e -- the method read separated from its call by the arguments

**Problem.** hermesc evaluates `o.m(args)` as GetById (the method), then the
arguments, then `CallN` with `this = o`. When an argument holds control flow
(`o.get ? o : {...}`, `c ? 1 : 2`), the structurer cannot keep the read and the
call in one expression: the output is
`L0: { r4 = a1; r3 = r4.m; ...; if (C) break L0; ...; break L0; }` followed by
`Reflect.apply(r3, r4, [A...])`. R3a refuses it (`unproven-this`) and R3b only
matches an inline member callee. The recompile then pays for `Reflect`,
`apply` and a `NewArray`, which shifts every register after it: on
react-navigation-example-0.85.3 this is the namespace-interop helper's forEach
callback (`Object.defineProperty(t, n, o.get ? o : {...})`), the bulk of
`diff:Call3(reg)` (11 -> 312 once spec 27 section 10 let the callback through).

**Choice.** `matchCondArg` (`match.ts`), tried only when no R3a-R3d site
exists in the list. For a statement whose FIRST evaluation is
`Reflect.apply(F, R, [A1..An])` (the statement value, an assignment's value, or
the object of a member read), n >= 1, F and R distinct registers: scan back to
the statement writing F. It must be `F = R.P` (P a simple member chain), at
top level or at the top level of a labelled block. Everything between the read
and the call becomes expressions, in order: an expression statement as itself;
`if (C) break L; T` as `C || (T)`, `if (!C) break L; T` as `C && (T)`;
`if (C) { T; break L; } E` as `C ? (T) : (E)`; a trailing `break L` ends the
block; a nested labelled block flattens the same way; a top-level `let x = v`
becomes `x = v` with `let x;` declared in front. The result is
`R.P((<those expressions>, A1), A2, ..., An)`; a block prefix before the read is
hoisted out of the block. Sound because the order is unchanged (read R and P,
then the argument effects, then A1..An, then the call) given the guards: no
write to R between read and call (the call's `this` is the value P was read
from; R is a frame-local register), F neither read nor written between, F read
exactly once in the call statement and either used nowhere else or overwritten
by that statement (the fold deletes the `F = R.P` store), no break to the block
from the hoisted prefix, and no block-scoped declaration in it. `check`
recomputes the splice from `before` and requires `after` to equal it.

**Rejected.** Folding only the callee (`R.P(A...)` with the statements left in
place): it moves the GetById after the argument effects -- `o.get` is a getter
call that could replace `o.m` -- and recompiles differently anyway. Recovering
a general ternary first and then reusing R3b: the conditional is not always a
single assignment (the interop callback builds an object and a closure in one
arm), and the comma form is exactly what hermesc lowers identically.

**Tests.** `tests/gate/emit/call-cond-arg.test.ts` -- fixture `130-call-cond-arg`
(at v94-v99 `pick`, `twoConds`, `reassign`, `viaGlobal` recompile to the
original normalised bytecode with object-literal property stores masked; at
every version no `Reflect.apply` keeps a callee read off its own `this`; failed
before this section with six such sites per version) and its negative twin
`131-call-cond-arg-other-this` (explicit `f.call(other, ...)`, a reused method
value: never rewritten onto the object the method was read from). Both
EQUIVALENT under the real VMs v84/v94/v96/v98/v99. Unit tests in
`tests/gate/passes/call-shape.test.ts` (receiver write, live callee, forged
after). v84 is left out of the identity check only: its decompiled `let`s
recompile with TDZ `ThrowIfEmpty` checks the original lacks (pre-existing).

**Measured** (`node tools/e2e/roundtrip-corpus.ts --only
react-navigation-example-0.85.3 --passes on`, `1baaa7c` -> this section):
IDENTICAL 6590 (45.65%) -> 6645 (46.03%) of 14437; 55 newly IDENTICAL, 0 newly
DIFFERENT. `diff:Call3(reg)` 312 -> 9, `diff:GetById(reg)` 388 -> 191. Buckets
that grew are first differences moving later, not regressions:
`diff:NewObjectWithBuffer/CreateClosure` 2 -> 307 (305 of them the interop
callback, now differing where hermesc places the hoisted `get` closure relative
to the object literal) and `diff:PutOwnBySlotIdx/PutByIdLoose` 2 -> 172 (170
from `diff:GetById(reg)`: an object literal with non-constant values now
recompiles its property stores as PutByIdLoose -- the object-literal bucket).

**Widening (2026-11-30, optmeth-1130).** Three refusals were shape gaps, not
soundness limits, and all three show up mainly in `call-shape-late` (R3k),
where `reg-split` has given the read its own web. (1) The read may be a
declaration `let F = R.P` (the split declares a web at its first write); a
`decl` of `F` stays in its place unless `F` is dead outside the call. (2) The
call may be the first effect of an `if` test, a `throw` argument or a
`switch` discriminant, and the descent to it passes a computed member's
register object, a binary operator's left operand (descended into when it is
not a register/literal), `&&`/`||`/`??`'s left operand, a unary operand, and
an assignment target `rO.p` / `rO[rK]` / `rO[lit]` (the reference holds only
bindings; the key's ToPropertyKey happens at the store, after the value, in
ES2025, V8 and Hermes alike). Never a loop test: it re-evaluates. (3) The
`methodRead` hand-off to the `method-read` rung applies only when the call is
its statement's whole work (`call;`, `r = call;`, `let r = call;`,
`return call;`), the only shapes that rung re-fuses; any other leading
position is R3e's. **Soundness fix found on the way:** every register the call
statement reads *before* the call (a left operand, a member object, a store
target) is now required unwritten by the statements R3e moves into the first
argument — `r9 = r2.m; r4 = 1; r5 = r4 + Reflect.apply(r9, r2, [r3])` used
to become `r5 = r4 + r2.m((r4 = 1, r3))`, reading `r4` before its write
(unit test in `tests/gate/passes/call-shape-method-read-split.test.ts`; no
hermesc-emitted instance found). Fixture `662-method-read-split` (counting
getters on every method; reproduces at v84/v94/v96). Measured (`Reflect.apply(`
in output): rn-template 1293 → 1253, react-navigation 3690 → 3605. What remains of the read-then-call
class is spread thin: the read used on two branch paths (one call per path,
still two reads in the text), global-access `if (!("X" in g)) throw` guards
between read and call (not expressible as an argument sequence), and calls
whose receiver is not provably the read's object.

## 10. R3g -- the v98+ `Function.prototype.call` diamond (`fcall-diamond`)

**Problem.** From bytecode v98 (and at v99), hermesc lowers `F.call(T, a...)`
to a diamond: `C = GetById F, "call"; JmpBuiltinIs Lfast, <functionPrototypeCall>, C`,
then a generic arm `CallN+1 Y, C, F, T, a...; Jmp J` and a fast arm
`CallN X, F, T, a...` (each arm re-materialising its own constant arguments,
often in different registers; `F.call()` has the fast arm load `undefined` as
`this`; past three arguments the generic arm is a long-form `Call` through the
outgoing-argument registers). It printed as
`if (C === __hbc_b_functionPrototypeCall) {fast} generic`, which recompiles to
something else (~184 functions in the roundtrip `diff:TryGetById(reg)`
bucket).

**Choice.** A stage-A annotation rung, `fcall-diamond`, owns the diamond; it
sets `if.keepOnly` to the generic arm and the emitter prints that arm alone,
with no test. `call-shape` R3b then turns the generic `Reflect.apply(F.call,
F, [T, a...])` into `F.call(T, a...)`, which hermesc compiles back into the
same diamond. One owner each: the diamond's proof is `fcall-diamond`'s, the
call form stays `call-shape`'s.

**Soundness.** The fast arm only runs when `C` is the VM's builtin
`Function.prototype.call`; then the generic arm's `Call(C, F, [T, a...])` is
by ES2024 20.2.3.3 exactly `Call(F, T, [a...])` -- the fast arm (a
non-callable `F` throws a TypeError either way; only the message text can
differ). When `C` is anything else (a shadowed own `.call`, an overridden
`Function.prototype.call`) the generic arm ran before and still does. So
printing only the generic arm is sound once `match` proves, from the
bytecode and never from the printed tree:

1. the branch is `JmpBuiltinIs[Not]` on builtin `functionPrototypeCall` of the
   module's own builtin table; fast = the arm taken when the test holds;
2. both arms are private (one predecessor, not handler entries), exit to one
   common join `J`, and share the same exception handlers;
3. symbolically evaluating each arm (unwritten register = its shared entry
   value; only `LoadConst*`/`Mov` before the call, else refuse) gives a
   generic callee equal to the tested register's entry value, a generic
   `this` equal to the fast callee, and equal remaining arguments (a missing
   `thisArg` = `undefined`);
4. every register whose final value differs between the arms is dead at
   `J`, and every register whose pre-call value differs is dead at each
   handler (`registerLiveAfter`);
5. the fast block occurs exactly once in the tree, alone (plus jumps) in one
   arm of this `if`.

The tree keeps both arms (stage A must stay CFG-isomorphic for the driver's
round-trip), so `keepOnly` is a transparent annotation; `check` re-derives
1-5 and asserts nothing but the annotation changed.

**Rejected.** A stage-B rewrite of the printed `if (c === __hbc_b_...)` shape:
it would have to re-prove arm equivalence from printed JS, where the
register-renamed constant loads and the outgoing-register `Mov`s are already
gone, and every printer change would move its matcher. Deleting the fast arm
from the IR outright: the stage-A driver's P1 edge check rejects it.

**The `apply` form.** hermesc's LowerBuiltinCalls also splits
`F.apply(T, arguments)` -- only when the `arguments` object has that call as
its one user -- into `JmpBuiltinIs Lfast, <functionPrototypeApply>, C`, a
generic arm `ReifyArguments* A; Call3 Y, C, F, T, A` and a fast arm
`CallBuiltin X, <applyArguments>, 3` with F and T in the outgoing registers
(the VM passes `this` = undefined itself). `applyArguments` calls F with
`this` = T and a copy of the caller frame's actual arguments (TypeError for a
non-callable F). With C the builtin, ES2024 20.2.3.1 does IsCallable(F)
(TypeError), CreateListFromArrayLike(A) -- A's own `length` and indices --
and `Call(F, T, list)`: the same call exactly when A still holds the actual
arguments. So the rung adds, for this form: the fast callee is the module's
`applyArguments` builtin with (F, T), the generic callee is the tested
register, `this` = F, then T, then the value of `ReifyArguments*` in that arm
(reify is modelled only here); and a whole-function CFG walk from every
`ReifyArguments* A` reaches no read of A, until A is overwritten, other than
another reify of A and this generic call (no long-form call's implicit
outgoing window covers A either). The object therefore never reaches code
that could write it, and Hermes never writes a frame's argument slots
(`LoadParam` copies them out), so its array-like view is the actual
arguments. `f.apply(t, args)` with any other array-like has no diamond (no
fast path; a null/undefined `args` is plain Function.prototype.apply). The
printed generic arm is `apply = F.apply; A = arguments; Reflect.apply(apply,
F, [T, A])`; R3e sinks the reified `arguments` (or the loose
`__hbc_arguments(arguments)` copy) into its argument position when the
arguments it moves past are pure and A is read only there and dies at the
call, giving `F.apply(T, arguments)`, which recompiles to the same diamond.
In a loose function with simple parameters `arguments-form` keeps the copy
helper (R-A3: the object escapes into a call), so that form prints
`F.apply(T, __hbc_arguments(arguments))`; the helper now captures
`Reflect.apply` at load, so a program overriding `Function.prototype.apply`
no longer reaches it.

**Known gaps.** `fcall-diamond` labels: the `break L` inside the hidden fast
arm still counts as a use, so `label-clean` keeps the wrapper (`L0: { ...;
break L0; }`, compiles identically). A long-form generic `Call` used to keep printing as
`Reflect.apply(C, F', [...])` when its block read a register before
reassigning it (fixture 170's `o.n.call(t, 1, 2, 3)`: `r4 = r3.n; r3 =
r4.call`), because `expressionOnlyCheck` refused every fold in such a list.
**Resolved (rt-fcall4):** the check now refuses only read-before-def
violations a rewrite introduces (spec 02 section 6, "Carried live-in
reads"), so it prints `F.call(T, 1, 2, 3)` and recompiles to the same call
shape at v98/v99; derived-constructor frames keep the strict form, so the
shapes super-call, inline-new and private-fields match are unchanged.
The loose `F.apply(T, arguments)` with simple parameters
prints `F.apply(T, __hbc_arguments(arguments))` (arguments-form R-A3), which
recompiles without the diamond.

**Tests.** `tests/gate/passes/fcall-diamond.test.ts`: fixture
`170-function-call-diamond` (two-argument, zero-argument, constant-argument,
five-argument, shadowed `.call`, overridden `Function.prototype.call`) is T2
PASS on the real VMs at 84/94/96/98/99 and has no shim left at 98/99;
hand-built arms pin the accepted shapes and the refusals (wrong callee, wrong
`this`, different argument/constant, arity, unmodelled instruction).
`tests/gate/passes/fapply-diamond.test.ts`: fixture `220-function-apply-diamond`
(strict, `this`-forwarding, loose, parameterless; negative twins: shadowed
own `.apply`, overridden `Function.prototype.apply`) is T2 PASS at
84/94/96/98/99 with no shim at 98/99; hand-built arms pin the apply proof
and its refusals (other builtin, other `this`, other function, non-arguments
array, untested callee, reify outside the apply form).

**Review 1110** (`tests/gate/passes/review-1110-diamonds.test.ts`). Fixture
`320-review-diamonds-probes` is a negative control, T2 PASS at
84/94/96/98/99 with all 26 v99 diamonds collapsed: bound, Proxy and
non-callable callees; `Function.prototype.call/apply` deleted, overridden
and restored mid-function and mid-loop; a getter on the callee read and on
`.call`; the receiver register reassigned inside the argument list; nested
diamonds; throws between the read and the call (long-form call in `try`);
parameters reassigned before a loose/strict/default-param `apply`;
`arguments` written (`[0]`, `length`), escaping through an arrow or an
alias, or used twice (hermesc emits no diamond then: the
`CreateArgumentsInst` has another user). One bug, outside the diamond
proof: the `__hbc_arguments` copy was a strict arguments object, so a loose
function's forwarded/escaping `arguments` lost `callee` (reading it threw
instead of giving the function); the copy is now made by a loose,
parameterless function (still unmapped) and takes the source object's own
`callee` descriptor (fixture `321-review-diamonds-arguments-callee`,
DIVERGENT at every version before).
