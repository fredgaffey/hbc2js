# 35 — web-dead-store: dead effect-free stores to an unread register web

Catalogue row R19. Stage B, after `reg-split`, before `var-naming`.
Acceptance fixture `640-template-dead-spill-reused-reg`; tests
`tests/gate/passes/web-dead-store.test.ts`.

## 1. Problem

`template-literal` folds `Reflect.apply(concat, C0, [S0, C1, …])` into a
template literal, which leaves its callee spill (`rN =
__hbc_HermesInternal.concat`) and its chunk-string loads (`rM = " values
… ]"`) behind as dead stores. `hermes-internal-dead-store` (R18) deletes the
spill only when the *register* is dead, so it cannot when the frame reuses
the register number for something else (a branch that `break`s out of a
labelled block, after which the same register is read again). The
2026-11-30 census measured 235 such spills on the react-navigation example
(296 `HermesInternal.concat` mentions in total) and 11 on rn-template.

## 2. Choice

Run after `reg-split`, when every register *web* has its own name. A store
`X = V` (or `let X = V`) is deleted when `X` is a register/web name with
**zero reads** in the frame (including the generator resume closure, which
shares the frame) and `V` is effect-free by construction: a literal, the
prelude shim `__hbc_HermesInternal`, a named property of it, or `rM.p` right
after `rM = __hbc_HermesInternal` in the same list (R18's argument: the shim
is the decompiler's own plain data object). An `init` is deleted only when
it is the name's only write, so no assignment is left without its
declaration. Iterated to a fixed point (a namespace store whose only reader
was a deleted member read goes too). The now-unreferenced names leave the
function's `decl` header through the existing F10 finaliser.

## 3. Rejected alternative

A real structured liveness analysis before `reg-split`, so R18 itself could
see past a labelled `break`: it re-derives def-use that `reg-split` already
computes, and would have to agree with it on every label/loop/try edge.
After `reg-split`, "zero reads of this name" is the whole proof.

## 4. Match

One site per function: the whole `ctx.fnBody`, statements in every own-frame
list (`stmtLists(…, { sameFrame: true })`), never inside a nested function.
Sequence-expression elements are out of scope (left for a follow-up).

## 5. Refusals

None recorded: a store whose name is read, or whose value is anything else
(a getter-capable member read, a call, a register copy), is not this rung's
idiom and returns `null` silently.

## 6. Check

Re-derive the deletions from `before`; `after` must equal them applied
exactly; and, independently of `match`, every deleted statement is
re-verified: register name, zero reads in `before` (own frame plus resume
closure), value effect-free by the check's own predicate, `init` only as
the sole write. `after` parses and introduces no free name.

## 7. Ordering and tests

`after: ["reg-split"]`, `before: ["var-naming"]` (names are still `rN_k`,
and `var-naming` must not spend a readable name on a deleted store). Tests:
fixture 640 at v84/v94/v96/v98/v99 (no spill or chunk store left in
`describe`/`blobUrl`/`label`; the getter twin `touch` keeps its `.concat`
read; gate tier PASS), plus hand-built sites for each guard.
