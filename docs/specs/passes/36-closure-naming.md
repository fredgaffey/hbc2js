# 36 — `closure-naming`: one name per env slot, across every function (ladder §5.4)

Stage B, catalogue R5 (its cross-function part; spec 07 owns registers only).
Code: `src/analysis/closure-slots.ts` (module half, `ModuleView.closureSlotNames`)
and `src/passes/closure-naming/` (owner-body half). Fixture `860-closure-naming-decl-alias`,
tests `tests/gate/passes/closure-naming.test.ts`.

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
- **R-CN3** the owner's top-level list holds `slot = N;`, exactly one
  top-level `function N`, and `slot` in a top-level `let`.
- **R-CN4** every top-level statement before the store is inert (function
  declaration, `let`, comment, directive, or a plain-name assignment of a
  literal, `this`, a function, an empty `[]`/`{}`, or a frame-local name), so
  no code can read the slot before it is written: after the rewrite the
  hoisted declaration would read as a function where the original read
  `undefined`. (v98/v99 fold fixture 860's `typeof later` read away at compile
  time, so the same source is renamed there, soundly.)
- **R-CN5** in the owner frame `N` is bound once (the declaration) and never
  assigned; `slot` is assigned once (the store).
- **R-CN6** `N` occurs nowhere inside any nested function or class (as any
  string value of its AST except literal/comment text; a `raw` node refuses):
  no inner binding can capture the renamed reads and no inner free read of
  `N` changes meaning.

Rewrite: delete the store and the slot's `let` entry, rename every `slot`
identifier in the whole owner body to `N`. Checker: independent re-derivation
on `before`, `after` must equal it, contain no renamed slot name, and parse.

Order: `after: [fn-naming, web-dead-store]` (the evidence is fn-naming's
declaration; every rung that matches `_eD_S` spellings -- super-call R-SC1,
babel-async, call-shape(-late)'s this-free slots -- has run), `before:
[var-naming]` (the owner's var-naming then sees `N` as taken).

## 4. Left for v2

- R-CN4 is a prefix rule; an escape rule (no closure that reads the slot is
  passed, stored or called before the store) would admit the module bodies
  that `require` first.
- Owners whose body sits under a top-level block (R-CN3).
- Register-alias stores (`_eD_S = e2`, 167 on rn-template) and var-naming's
  invented names lifted to slots (spec 07's evidence is per-register).
