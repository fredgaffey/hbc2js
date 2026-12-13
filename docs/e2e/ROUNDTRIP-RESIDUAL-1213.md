# Round-trip residual classification, rn-template-0.72 passes-on (rtclass-1213)

Input: the passes-on round-trip run of rn-template-0.72 (HBC v94, `hermesc
-O`, strong normalisation; 2674/4125 IDENTICAL, 64.82%). The four largest
first-difference buckets were re-classified by root cause, not by the first
differing opcode: `diff:LoadConst(operand)` 218, `diff:LoadParam/LoadConst`
115, `diff:LoadConst/GetGlobalObject` 77, `diff:LoadConst/CreateClosure` 62
(472 functions in all).

Why the buckets are mixed: `hermesc -O` hoists every constant of a function
into the entry block, so almost any change in the body (an extra `1n`, a
missing `"default"`, one more register) first shows up as a different
`LoadConst` in the prologue. The first differing line says little about the
cause. Each function was re-dumped (`compareModule` with
`HBC2JS_DUMP_DIFF`, one hermesc run per module, 240 modules), and classified
by the difference in its opcode multiset and constant set between the
original and the recompile.

## Ranked causes

| # | cause | fns | buckets (fns) | example | fixable? |
|---|---|---|---|---|---|
| A | `Inc`/`Dec` printed as `x = typeof x === "bigint" ? x + 1n : +x + 1`: the recompile gains a `TypeOf`, a branch and the constants `1n`, `"bigint"` | 133 | LoadConst(operand) 121, LoadParam/LoadConst 12 | module_5 fn#194 | yes, emitter (fixture 920) |
| B | leftover `Reflect.apply(F, undefined, [...])`: call-shape R3a refuses a callee that is not a simple chain (`r(d[1])(x)`, `g(a)(b)`), so the recompile reads the global `Reflect`, builds an array and calls `apply` | 95 | LoadConst/GetGlobalObject 74, LoadConst(operand) 16, LoadParam/LoadConst 4, LoadConst/CreateClosure 1 | module_0 fn#74 | yes, pass (fixture 921) |
| D | hermesc `-O` inlines the recompiled IIFE (Babel `_interopRequireWildcard` with its `WeakMap` cache); the original kept the closure (`CreateEnvironment` + `CreateClosure`). The parent gains the helper's body (`CreateThis`, `Construct`, `"default"`, `"function"`, `"object"`), and the helper itself is counted as `tree:unmatched-closure` | 67 | LoadParam/LoadConst 65, LoadConst(operand) 2 | module_12 fn#216 | unknown: something in the original helper (probably its own environment) blocks the inliner and the decompiled body loses it. Needs a look at fn#217 |
| E | a closure created mid-body is printed as a hoisted nested `function` declaration, so its `CreateClosure` moves into the entry block (Babel `_isNativeReflectConstruct`: `return (_isNativeReflectConstruct = function () { return !!t; })()`) | 56 | LoadConst/CreateClosure 56 | module_51 fn#748 | yes, emitter or fn-naming (fixture 922) |
| C | a `for-in` not recovered: it is printed through the runtime helpers `__hbc_pnames` / `__hbc_nextPName`, so `GetPNameList`/`GetNextPName` become calls | 50 | LoadConst(operand) 37, LoadParam/LoadConst 13 | module_46 fn#387, module_150 fn#1627 | yes, for-in pass coverage (Babel `_interopRequireWildcard`'s `for (var t in e)` loop body with `hasOwnProperty.call`); no fixture yet |
| F | same opcode multiset, different constant placement (for example `LoadConst val#3` given its own register in the original) | 12 | LoadConst(operand) 12 | module_277 fn#2844 | probably irreducible register-allocator behaviour, not looked into |
| G | other (mixed: `Mov` and `LoadConst` count drift from register splitting, `JEqual` against `Eq`+`JmpTrue`, try-shape) | 59 | LoadConst(operand) 30, LoadParam/LoadConst 21, LoadConst/CreateClosure 5, LoadConst/GetGlobalObject 3 | module_1 fn#88 | not classified further |

Classification order: A, then C, D, B, then E/F (equal multisets), then G. A
function counts under its first matching cause only. A's guard shows up in
210 `Inc` sites across the split tree; 133 of them assign the result to the
operand (`x = typeof x … x + 1n`). Cause D also explains most of the
separate 52-function bucket `tree:unmatched-closure(orig 1 vs recompiled 0)`.

The known `let r2 = Promise; return new r2(...)` TDZ gap (fixture 760,
`viaGlobal`) does not show up in these four buckets.

## Fix designs (not implemented)

**A, `Inc`/`Dec` (fixture 920; 133 fns).** Where: `src/emit/lower.ts`, the
`case "Inc": case "Dec":` lowering. Print `dst = src; ++dst` (`--dst`), or
just `++dst` when `dst` and `src` are the same register. Soundness: the
prefix `++`/`--` on a binding is exactly the spec operation `Inc`/`Dec` run:
ToNumeric of the old value, then +1/-1 by BigInt or Number arithmetic,
stored back. The conditional was a hand expansion of that and has the same
result for every input (fixture 920 checks numbers, numeric strings,
BigInts, `"a"` and `undefined`). `dst` is a register-local binding, so
nothing can observe the write. Checked by hand: rewriting the conditional to
`let r0_2 = v; ++r0_2;` in the decompiled fixture makes `bump`, `pre` and
`down` round-trip IDENTICAL at v94 and v99 (hermesc coalesces the copy).
`ToNumeric` (`typeof s === "bigint" ? s : +s`) is the same kind of
expansion. When it feeds an `Inc` (postfix `x++` used as a value) the pair
is `old = dst = src … ++dst`, and that is left for a follow-up.

**B, impure callee with undefined `this` (fixture 921; 95 fns).** Where:
`src/passes/call-shape/match.ts`, `classifyNode`'s non-member branch, which
returns `impure-callee` before it tries R3a. For a callee `F` that is not a
`member` (or an optional chain), `Reflect.apply(F, T, [A...])` and `F(A...)`
evaluate the same things in the same order: `F`, then `T` (a proven
`undefined` has no effect), then `A...` left to right. Then both call the
value of `F` with `this` undefined. Only a member or optional-chain callee
would change the receiver or the short-circuit, and those keep their
existing paths. An identifier `eval` has to stay excluded, because
`eval(x)` is a direct eval. The printer must put parentheses around a
`new`/`func`/`seq` callee (it already does for `seq`). Checked by hand:
fusing `Reflect.apply(a1(r3), r2, [r3 + 1])` to `a1(r3)(r3 + 1)` makes
`run` and `viaArg` IDENTICAL at v94. Error text: V8's "... is not a
function" message gets the original call-site text, which is better than
the current `Reflect.apply` message. **Fixed (r3a-1213):** R3a any-callee
(spec 04 section 4). Fixture 921 now round-trips for `viaArg` at every
version and `run` at v94-v99; v84 `run` keeps a separate residual (the
parameter copy `let r3 = a2;` recompiles with a `ThrowIfEmpty`), pinned as a
`todo` in `tests/gate/emit/rtclass-1213-residual.test.ts`.

**E, closure position (fixture 922; 56 fns).** Where: the nested-function
placement in the emitter (declarations are printed at the head of their
parent). When the original `CreateClosure` is not in the entry block (or
the closure is assigned somewhere other than a slot only it initialises),
print it as a function expression at its `CreateClosure` position
(`_e1_1 = function probe() { … }`) instead of a hoisted declaration.
Soundness: a declaration is created at scope entry and an expression where
it stands. The closure captures only environment slots, and those are read
when it runs, not when it is created, so either placement gives the same
behaviour as long as nothing calls the closure before the original
creation point. Printing at the original point preserves exactly that. Not
yet checked by hand: removing the declaration alone was not enough (the use
site reads the hoisted name), so the fix has to print the expression at the
use site.

**C, for-in (50 fns).** Fixable in the for-in pass: Babel
`_interopRequireWildcard`'s loop (`for (var t in e) if ("default" !== t &&
{}.hasOwnProperty.call(e, t)) …`) stays on the `__hbc_pnames` path. Next
step: a fixture with that exact loop body.

## Acceptance tests

`tests/gate/emit/rtclass-1213-residual.test.ts` has one `todo` test per
fixture (920, 921, 922). Each pairs the named function with the recompile
by normalised text and asserts that it is identical. Each fix should turn
its test from `todo` into a plain test.
