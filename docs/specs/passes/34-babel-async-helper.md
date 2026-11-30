# 34 — `babel-async`: Babel's `_asyncToGenerator` back to `async function` (stage B)

Rung `babel-async` (`src/passes/babel-async/`), catalogue row 19's
Babel-runtime spelling, plus the module-level proof it reads
(`src/analysis/babel-async.ts`, `ModuleView.babelAsyncSlot`).

## 1. Idiom evidence

A Babel preset that lowers `async` (rn-template's, RN 0.72) emits, through
`@babel/runtime`:

```js
var _asyncToGenerator2 = _interopRequireDefault(require(deps[k]));
function _f() { _f = (0, _asyncToGenerator2.default)(function* (x) { ... yield X ... }); return _f.apply(this, arguments); }
```

Decompiled at v94: `let r3 = (0, _e804_3["default"])(function* _fn3497(a1) { ... r1 = yield r1; ... })`.
The helper is an ordinary Metro module (MIT source, `@babel/runtime/helpers/asyncToGenerator.js`):
`_asyncToGenerator(n)` returns a function that captures `this`/`arguments`,
returns `new Promise((r, o) => { a = n.apply(t, e); _next(undefined) })`, and
`asyncGeneratorStep` runs `a[key](arg)`, resolves with `value` when `done`,
else `Promise.resolve(value).then(_next, _throw)`. That is exactly the
`async function` protocol with each `yield` an `await`. rn-template: 3 proved
helper slots (modules using async), 6 async sites in source. react-navigation
(v98) has no such helper (its async is native, spec 25). Ignite: absent here.

## 2. Pass placement

`after: [expr-rebuild, global-access, call-shape, yield-recovery, yield-loop]`
(the argument must already be a `function*`), `before: [async-recovery,
fn-naming, reg-split, var-naming]` (D23: the matcher reads `_e<env>_<slot>`
names). **Module-level fact (framework input):** `ModuleView.babelAsyncSlot(env, slot)`,
computed lazily once per module the first time a rung asks — a bundle with
no candidate call pays nothing.

The proof (`babelAsyncSlots`), bytecode-level and allocator-independent:
each function of a candidate helper module is read straight-line with
*symbolic* registers (`F2.p1`, `G."Promise"`, `F4`, a call's rendered text —
never a register number; env loads resolve through the env graph to the value
the owner stored; `GetById*`/`PutById{Loose,Strict}`/`GetByIndex`/v>=97 shape
buffers normalised) into a sorted multiset of events per closure. A module is
asyncToGenerator / interopRequireDefault when its closure tree (creation order,
param counts, handler counts) reads event-for-event as the constants
`ASYNC_TO_GENERATOR` / `INTEROP_REQUIRE_DEFAULT`, measured on rn-template (v94,
Metro `-O`) and fixture 580 (all five versions, no `-O`; the one difference,
v>=98 inlining `_next(void 0)` into the executor, is a listed alternative).
A user module's env slot is proved when it has exactly one store anywhere,
in its Metro factory, before the factory's first branch, of
`require(deps[j])(undefined, require(deps[k]))` with dep j interop and dep k
asyncToGenerator.

## 3. Ownership, writer, checker

Site: the function body (F1); owns one call `(0, _eE_S.default)(function* …)`
(bare-member callee also accepted: the helper never reads `this`). Writer:
the call becomes the generator as an `async function` expression, every own
`yield X` → `await X`. Checker (independent): re-finds a proved-helper call on
a generator in `before` whose substitution — generator text with each
`yield` JSON-rewritten to `await` — yields exactly `after`.

## 4. Refusals

R-B1 `helper-unproved` (slot not proved); R-B3 `yield-delegate`; R-B4
`nested-generator` (the yield→await map is not frame-aware); R-B5
`await-present`; R-B6 `bare-yield`. A callee not of the `_eE_S.default`
form, or an argument that is not yet a `function*` (yield-recovery refused
it) is R-B0, silent.

## 5. Acceptance tests

`tests/gate/passes/babel-async.test.ts`: A1 580's helper proved at all five
versions; A2 581 (a look-alike: `"throw"`→`"return"`, `then(o, r)`) never
proved; A3 580's two functions become `async function` with 3 awaits at
v84/94/96 and stay `function*` with the rung skipped; A4 581 untouched;
A5 rn-template: 3 slots proved, no `(0, …default)(function*` left.
Equivalence (`tests/gate/decompile/equivalence.test.ts`) runs 580/581 against the VM.

## 6. Open questions / accepted residuals

* Observable drift accepted (as spec 25 §8 did for ticks): the recovered
  function's `.length`/`.name`, its missing `prototype`, `new` throwing, the
  intrinsic (not current global) `Promise`, and microtask counts. Babel's own
  call shape (`_f.apply(this, arguments)`) observes none of them.
* The fingerprint is a multiset of dataflow-rendered events per closure, so
  it does not distinguish which arm of `done ? … : …` an event sits in; a
  helper differing only by swapped arms would pass. Exports objects are
  assumed not reassigned by other modules.
* v98/99: the generators are spec 25 §8 shells (`yield*`), R-B3. rn-template:
  all 6 sites recovered since section 8.

## 7. Landed — 2026-11-30

Rung, analysis, fixtures 580/581, tests as above.

## 8. Register callee — 2026-11-30 (asyncres-1130)

Measured on rn-template (v94): with spec 25 sections 10-12 on main every
wrapped generator already reached this rung as a `function*` (no yield-family
refusal left on it; `__hbc_makeGenerator` survives only as the emitted
helper's definition), so 3 of 6 sites were recovered and the other 3 were R-B0:
the callee was a copy, `R = _eE_S["default"]; R(function* …)` (2) or
`R = _eE_S; (0, R["default"])(function* …)` (1). Choice: accept a callee `R`,
`R.default` or `(0, R.default)` when the call is the whole value of its
statement (`call;`, `T = call;`, `let R2 = call;`, `return call;`) and the
nearest earlier statement *of the same list* that writes `R` is exactly the
copy `R = X` (`X` the slot's `.default`, resp. the slot, possibly itself
through one more such copy). Statements of one list run in order, so that copy
ran and nothing rewrote `R` before the call. Registers are frame-local; a
nested frame whose own passes already ran holds renamed locals (`let list =
…`), which must additionally be written once in the whole frame and never
mentioned by a closure. The call's frame is found among the nested function
bodies, because the generator argument is only `function*` in the outer run.
The checker re-derives the copy by a forward replay of the list. Rejected
alternative: a whole-function single-def requirement — before `reg-split`
every such register is reused (`r7 = r4["default"]` … `r7 = _fn4062`), so it
recovers nothing. Fixture `582-babel-async-register-callee` (four register
forms recovered, a conditionally rebound copy kept as `function*`;
EQUIVALENT v84/94/96). rn-template: `async function` 3 -> 6, no helper call
on a generator left.
