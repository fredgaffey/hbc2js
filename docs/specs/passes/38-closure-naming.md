# 38 — `closure-naming`: one name per env slot, across every function (ladder §5.4)

Stage B, catalogue R5 (its cross-function part; spec 07 owns registers only).
Code: `src/analysis/closure-slots.ts` (module half, `ModuleView.closureSlotNames`)
and `src/passes/closure-naming/` (owner-body half). Fixtures `860-closure-naming-decl-alias` (v1), `910`-`912` (v2), `970` (section 7
inner name) and `1021` (R-CN7),
tests `tests/gate/passes/closure-naming.test.ts` and `closure-naming-v2.test.ts`.
(Numbered 38: 36 is the string-array-decode spec.)

## 1. Problem, choice, rejected alternative

An env slot prints as `_eD_S`: one binding shared by the owner of environment
`D` and every closure below it. A readable name must be picked once per slot
and applied in all of those functions, and must neither capture a free name
nor be shadowed at any depth. At `-O` the source binding name is gone; the
one piece of evidence that survives is the **bytecode name of a closure stored
in the slot** (`const run = function runner…`, a hoisted `function helper` that
inner closures call). v1 names exactly those slots.

**Choice: rename in the owner, on the owner's whole body.** Stage B runs
bottom-up (`src/emit/index.ts` emits a function's children before running its
passes on it), so when the owner's passes run, its body already contains the
final text of every nested closure. The rung renames the slot in that one
list, nested bodies included: one decision, one site, all functions. What the
owner's AST cannot see (stores in other functions, unresolved accesses,
per-site copies, G2 factories, view writes) is settled from bytecode once per
module (§3).

**Rejected: a per-function rename from a precomputed module table.** Each
function would rename its own `_eD_S` reads from a table built before stage B.
Hygiene then has to be proved from bytecode alone (which names var-naming and
fn-naming will later invent in each function, which globals global-access will
surface), and any function that refuses locally leaves a reader of an
undeclared name: one function's refusal must become every function's refusal,
which a per-function driver (and the parallel emitter) cannot coordinate.

## 2. Measurement (2026-12-13, `tools/passes/closure-naming-census.ts`)

| corpus | slots | functions per slot 1 / 2 / 3 / 4 / 5+ | module-level candidates | renamed by v1 |
|---|---|---|---|---|
| construct fixtures, v84 | 287 | 3 / 205 / 61 / 12 / 6 | 44 | 23 |
| construct fixtures, v96 | 280 | 1 / 200 / 61 / 12 / 6 | 43 | 22 |
| construct fixtures, v99 | 864 | 318 / 428 / 72 / 24 / 22 | 30 | 7 |
| rn-template (v94) | 3675 | 11 / 2301 / 701 / 282 / 380 | 918 | 179 |

Most slots (rn-template: 2,757 of 3,675) never hold a named closure and keep
`_eD_S`. Of rn-template's 739 unrenamed candidates, 561 do print `_eD_S = N;`
but either sit below the owner's top-level list (a module body inside a
block) or follow a call (§3 R-CN4); 167 store a register alias, 13 an
unnamed `_fnN` (fn-naming refused the name). v98/v99 inline most
single-closure slots away before any naming happens.

## 3. Conditions (all must hold; any failure keeps `_eD_S`)

Module half (`closureSlotCensus`):
- **R-CN1** the slot is lexical, every access resolved, exactly one store in
  the module, made by the environment's owner; no unresolved access to that
  slot index anywhere, no view write, and the environment is on no chain a
  per-site copy, a factory, or a multi-environment closure can remap.
- **R-CN2** the stored register's last write in the store's own basic block
  is `Create*Closure` of a function whose bytecode name is an identifier the
  emitter never mints. Two slots of one owner claiming the same name: neither.

Owner half (`classify`, on the owner's `fnBody`):
- **R-CN3** (v2) the store `slot = N;` (or `slot = V;`, V a register alias,
  §5) sits in the owner's top-level list or under a chain of top-level
  labeled blocks and `try` blocks (each runs once, from its start); the
  owner's top-level list holds exactly one `function N` and `slot` in a
  top-level `let`. A store under `if`, a loop or a handler is not matched.
- **R-CN4** (v2) the escape rule, §5. (v1 required every statement before
  the store to be inert; fixture 860's `typeof later` read still refuses.)
- **R-CN5** in the owner frame `N` is bound once (the declaration) and never
  assigned; `slot` is assigned once (the store).
- **R-CN6** `N` occurs nowhere inside any nested function or class (as any
  string value of its AST except literal/comment text; a `raw` node refuses):
  no inner binding can capture the renamed reads and no inner free read of
  `N` changes meaning.

- **R-CN7** (hunt3-1214, fixture 1021) `N` is none of `arguments`,
  `undefined`, `NaN`, `Infinity`. R-CN6 walks identifier strings, but an
  inner function's `arguments` prints from an `argumentsObject` node and the
  three literal values from `lit` nodes, so the walk cannot see that an inner
  `arguments()` call would read the inner arguments object, not the slot.

Rewrite: delete the store and the slot's `let` entry, rename every `slot`
identifier in the whole owner body to `N`. Checker: independent re-derivation
on `before`, `after` must equal it, contain no renamed slot name, and parse.

Order: `after: [fn-naming, web-dead-store]` (the evidence is fn-naming's
declaration; every rung that matches `_eD_S` spellings -- super-call R-SC1,
babel-async, call-shape(-late)'s this-free slots -- has run), `before:
[var-naming]` (the owner's var-naming then sees `N` as taken).

## 4. Not covered (after v3)

- Owners where the slot's `var` hoisting stores `undefined` first (v84/v94
  store twice; the module half refuses, R-CN1).
- var-naming's invented names lifted to slots (spec 07's evidence is
  per-register).
- The §2 census row is still v1's; the round-trip effect is measured in section 7.

## 5. v2: the escape rule (2026-12-13)

**Problem.** v1 refused every store preceded by a call: 561 of rn-template's
739 unrenamed candidates follow `require(...)` or sit under a top-level
block. **Choice.** Before its store the slot is `undefined`; after the rename
it reads as the hoisted function. Only code that reads the slot can tell, and
other functions read it only through a closure the owner created. So the
rename is sound if, on every path that runs before the store, nothing reads
the slot directly and nothing creates, passes, stores or calls a closure that
reads it. A call such as `require(...)` is fine: it cannot reach a closure it
has never been handed. **Rejected:** a callee-purity analysis of the calls
before the store (a list of "safe" callees) -- unknowable for `require` and
not needed, because the closure has to escape first.

`match.ts`, pure and unit-tested on hand-built ASTs:
- `slotReaders(body, slot)`: the slot plus every owner-frame `function`
  declaration (any block depth) whose text mentions the slot or another
  reader, to a fixpoint. A declaration only defines; mentioning its name
  (call, argument, property store, copy into another slot) is the escape.
- Before the store (every level of the store's path, in order), a statement
  refuses (`read-before-store`) if its text, nested function bodies
  included, mentions a reader or holds a `raw` node -- except `local =
  reader;` / `let local = reader;` with `local` an owner-frame `let` that is
  not an env slot (and not a parameter, which `arguments` aliases): no other
  function can see it, so it joins the readers instead.
- `abrupt-before-store`: a labeled container refuses if a `break` to its
  label precedes the store anywhere below it. A `try` container refuses if
  the handler, the finalizer, or anything after the try (innermost list
  first) can read the slot after a caught throw left it unwritten; the scan
  (`runsReader`) drops a local alias that straight-line code overwrites
  (`r0 = __exc`), but stops dropping after the first compound statement (a
  break could skip the overwrite).
- `alias-store` (R-CN2's register-alias case, rn-template's 167): `slot = V;`
  is accepted when V is an owner-frame local defined exactly once in the
  frame, by `V = N` / `let V = N` earlier in the store's own list. V stays
  (later rungs inline or name it); only the store goes.

Rewrite: the store is deleted by identity wherever it sits (top level or
inside its labeled/`try` blocks). Fixtures: 910 (calls and a top-level
`try` before a register-alias store; renamed at v96-v99, v84/v94 refused by
the module half), 911 (passed, called through a hoisted reader, stored on an
object: all refused at every version), 912 (store inside a top-level `try`
renamed at every version; a function returned after the try that reads the
slot refuses).

## 6. v3: the function-expression store (2026-12-13, land2-1213)

clospos-1213 (print a closure created outside its host's entry block as an
expression at its site, ROUNDTRIP-RESIDUAL cause E) landed in land2-1213 and
was reverted the same day (d7606eb7); cause E is open
(`rtclass-1213-residual.test.ts`, todo). v3 still accepts a function-expression
store, `V = function NAME(...) {...}; slot = V;` (V a register; var-naming
later folds it into `let V = ...`) or `slot = function NAME(...) {...};`,
wherever the emitter still prints one (a closure created more than once per
activation, spec 27 section 12), with no hoisted declaration. Choice: keep
the expression where it is created and rename the slot to NAME there: the
slot's `let` becomes `let NAME`, the store becomes `NAME = function (...)
{...};` at the same site, and V (its `let` entry and its definition) goes.
The inner name is dropped unless the function's own text mentions NAME: an
anonymous function expression assigned to a plain identifier gets `.name`
NAME by NamedEvaluation, so dropping it is exact; when the body refers to
NAME it keeps its own binding. Extra conditions on top of section 3 and the
section 5 escape rule: V is mentioned nowhere else in the owner frame
(`alias-store`), and NAME occurs nowhere in the owner body outside that
function expression and is not a parameter (`nested-occurrence`). (History:
narrowing clospos to hoist again when the slot was once-stored was rejected,
as it would have put back the round-trip `CreateClosure` move; clospos is
since reverted.) Pinned by
the v3 unit tests in `tests/gate/passes/closure-naming.test.ts` and by
fixtures 910/912 (`closure-naming-v2.test.ts`).

## 7. The slot-order obligation (2026-12-13, land2-1213)

A rename must not change the recompile. Probed with hermesc v94 and v99
(`let x, y, z; ... function y2() {...}; y = y2;` against `let x, z; ...
function y() {...}` against `let x, y, z; ... y = function () {...};`): a
hoisted `function NAME` that a closure captures takes the LAST environment
slot and is created in the prologue (v94; v99 inlines it), while the
expression form keeps the original slot index and creation site exactly.
v1/v2 folded the slot into the declaration, which cost rn-template 339
round-trip-exact functions (`LoadFromEnvironment(imm)` buckets). So every
rename now uses the section 6 form: `let NAME` stays at the slot's place in
the `let` list, the hoisted declaration is removed, and the store becomes
`NAME = function [NAME](...) {...};` at its site (any `V = NAME` register copy
goes too). Because the closure no longer exists before the store, NAME must
not occur anywhere in the owner body outside the declaration, the store and
the copy (`owner-binding`). No declaration form preserves the order, so
readability yields here. Pinned by "a rename never costs round-trip identity"
in `tests/gate/passes/closure-naming.test.ts` (fixtures 860/910/912, every
version: each function exact with closure-naming skipped is exact with it
on). rn-template passes-on: 2849 IDENTICAL when measured with clospos in the tree
(2850 with closure-naming off; the one left was module 289 fn#2989, fixed
below); 2821 after its revert (d0b7f861, `docs/e2e/roundtrip-baseline.json`).

The inner name of the stored function is kept only when the function itself
reads NAME as an identifier (`identIn`, exact over the tree). Module 289
fn#2989 was first blamed on its unrenamed, twice-stored hoisted `v`; a
bytecode diff of the recompile showed the real cause: its renamed closure is
called `k`, and the old JSON text search for `"k"` matched every node's kind
key, so `k = function k(...)` kept its name, the renamed slot reads inside it
bound to the function-expression name, and hermesc gave that name a new
environment slot (`StoreToEnvironment r1, 15`). A hoisted declaration that is
not itself captured, like `v`, does not move. A function that reads both its
own name and the slot refuses (`nested-occurrence`): keeping the name rebinds
the slot reads, dropping it rebinds the own-name reads, and both change the
recompile. Fixture 970 (cnhoist-1213) carries the shape and joins the
round-trip test.

**Cost (perffix-1214).** The "is NAME mentioned anywhere else in the owner
body" checks (`mentions` in `match.ts`) run per candidate; a module factory
has hundreds of candidates, so a whole-body walk per candidate was quadratic
(rn-template passes-on 11 s -> 25 s when v3 landed). Each check now consults
the memoised per-statement name set (`ownNames`, the same strings-and-raw test
as the exact scan) and walks only the top-level statements that can contain
the name. Output is byte-identical (all construct fixtures, all versions,
passes on and off, plus rn-template).
