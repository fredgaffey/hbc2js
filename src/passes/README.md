# Writing a pass (D12 / D12a) — read this and your pass's catalogue row, nothing else

A pass makes the decompiler's *correct* output *readable*. It never makes it
more correct. If a pass is deleted the build still passes; the JS just looks
like the bytecode again. `--passes=none` is exactly that (PL-05).

## The contract

`src/passes/<name>/` holds `index.ts`, `match.ts`, `rewrite.ts`, `check.ts`,
and exports one object of type `Pass` (`src/passes/types.ts`):

```ts
export const myPass: Pass<Stmt, MySite> = {
  name: "my-pass",          // kebab-case, identical to the directory name
  stage: "A",               // A = the structurer's tree IR; B = the JS AST
  targets: ["04-for-loop-basic"],   // fixtures that exercise it
  catalogue: [4],           // docs/LOWERING-CATALOGUE.md row numbers (PL-06)
  after: ["loop-cond"],     // optional ordering constraints, checked at
  before: [],               // registry-selection time, not at run time
  match, rewrite, check,
};
```

* **`match(node, ctx) → Match | null`** — pure, and it *must not mutate*.
  Recognises exactly one Hermes lowering idiom. Return `null` for everything
  else, generously: a refused site costs nothing, a wrong match costs
  correctness. The driver calls it on every node, innermost (post-order) first.
  If your rung recognises a site but declines it for a *named* reason (not a
  plain "this isn't my idiom" `null`), call `ctx.refuse?.(node, reason)`
  before returning `null` — the one side effect `match` is allowed, since it
  never changes what `match` returns. The framework dedupes by `node` identity
  per pass per function and turns the result into one `W_PASS_REFUSED` info
  diagnostic per reason (`{ pass, reason, count }`), so a refusal is no longer
  silent (docs/specs/passes/25-yield-async-recovery.md §5; see
  `yield-recovery`/`async-recovery` for the pattern).
  A `Match`'s `root` is documentation only — **the driver splices the exact
  node it called `match` on, never `m.root`** (`driver.ts:47,66`); if your
  `root` disagrees with the matched node, that disagreement fails silently.
  `m.at.offset` is the one field the driver actually reads back out of a
  match besides the node itself: it is what `--emit-tree`/`--emit-ast` and
  every `W_PASS_ABANDONED` line print, so make it point at the site.
* **`rewrite(m, ctx) → node`** — pure. Builds the replacement for the captured
  shape only. Never reads the tree outside `m`.
* **`check(before, after, ctx) → { ok, reason? }`** — the site-local guard.
  This is where a pass earns the right to fire. Say what your rewrite assumed
  and assert it here; a stage-A rewrite that is pure annotation (the tree is
  unchanged) gets *no* help from the driver's round-trip, so `check` is the
  only guard it has.

**Idempotence (PL-08).** A pass must be a fixed point: run it twice and the
second run rewrites nothing. Both shipped stage-A rungs get this for free the
same way — `rewrite` sets an annotation (`form !== undefined`, `hideLabel`,
…) that `match` itself checks for and refuses to match again, so a site that
already carries the annotation is invisible to a second pass. A stage-B rung
has no annotation field to piggyback on (it rewrites the AST itself, not a
sidecar field on it), so it must reach the same fixed point structurally:
`match` must return `null` on its own `rewrite`'s output, not merely on the
original shape.

Registration is one entry in `src/passes/ladder.ts`, the one ladder file:
position (order there = run order), a mandatory one-line `why`, `spec`, and
the rung's `after`/`before`, version `gate` (`{ minHbc?, maxHbc?, layouts? }`
as data) and `optIn`. A pass object in `<rung>/index.ts` carries none of
these (it says what the rung does, not where it runs); `registry.ts` derives
`REGISTRY` from the ladder, and a late rerun is written only as
`rerun(base, {...})`. Then `UPDATE_PASS_ORDER=1 npm test --
tests/gate/passes/pass-order.test.ts` regenerates the flat rendering
`tests/gate/passes/pass-order.expected`, which also checks every declared
constraint, name and gate. A rung whose output is not runnable JS (`jsx-recover`,
D20) sets `optIn: true` in its ladder entry: it is registered, ordered, catalogued and tested like
any other, but `enabledPasses` drops it unless `optIn: [name]` (the CLI's
`--jsx`) selects it — so the default pipeline, the one the equivalence gate
executes, never runs it.

## What the driver does for you (`src/passes/driver.ts`)

One pass at a time, innermost site first, until the pass stops matching:

1. `rewrite`, then `check`. A `false` verdict → **that site only** is
   abandoned; the node stays in the tree untouched, a `W_PASS_ABANDONED`
   diagnostic is recorded, and the site is never retried (D12). The real
   backstop behind "never retried" is `MAX_SITES_PER_PASS` (`driver.ts:23`,
   10,000): `refused` is keyed by node identity, so a matcher that keeps
   producing genuinely fresh matches forever (PL-08 says it must not) is
   stopped rather than looping the process to death.
2. The rewrite is spliced into the whole function and spec 04 §5's
   `reconstruct` + `checkIsomorphic` round-trip is re-run over the **whole
   function**. A rewrite that changed the CFG is abandoned the same way.
3. An exception escaping `match`/`rewrite`/`check` is `E_PASS_CRASH` (PL-04),
   never a silent skip: an escaping throw means the pass is unsound.

So a bad pass degrades output, it never breaks it — but only if `check` is
honest.

**D14 invariant.** `LoopForm.init` (and `.step`) is an `Expr`, never a
declaration: the emitter prints `for (r1 = 0; …)`, and must never print
`for (let i = 0; …)` — the latter is Node's per-iteration `let` binding,
which the bytecode does not have (Hermes shares one binding across every
iteration; see D14 in `docs/DECISIONS.md`). A pass that hands the emitter a
declaration here would be quietly wrong at the one point this project treats
"the bytecode's own semantics, not the source's" as non-negotiable.

## Stage B: the JS AST

Everything above is stage A (the structurer's tree IR). A stage-B rung's
`Pass<readonly Stmt[], TData>` operates one level down, on `src/emit/ast.ts`'s
JS AST, at the granularity of **a statement list**: `match` takes one list,
`rewrite` returns its replacement, `check` compares two lists. This is the
granularity at which a rung can move a value between statements — the tree
IR's nodes are too coarse for that.

The stage-B driver (`src/passes/ast.ts`'s `applyAstPasses`) mirrors the
description above with two differences: sites are enumerated by `stmtLists`
(every statement list reachable from the function body, innermost first,
skipping any nested function's body — that is a separate site, already
processed under its own context), and the whole-function guard is cheaper —
stage A's per-site tree round-trip has no stage-B equivalent (there is no CFG
to reconstruct), so instead `parses` runs **once per (pass, function)**,
after that pass's sites are exhausted; on failure the whole pass's work on
that function is reverted, not just the last site, and one `W_PASS_ABANDONED`
records `"whole-function parse failed"`. `ctx.fnBody` is the *current* whole
function body, re-derived after every accepted site, for a rung that needs a
whole-function answer (liveness, free names) from one list. `--emit-ast`
mirrors `--emit-tree`.

Stage B also has a deterministic per-function **work budget** (statement
visits: each site round is charged the function's statement count; default
`AST_PASS_WORK_DEFAULT`, override `HBC2JS_AST_PASS_WORK`). The driver rescans
from the top after every accepted site, so a huge straight-line body (corpus
a05: a 42k-statement icon-registry factory) is cubic; past the budget the pass
in flight is reverted, the remaining passes are skipped for that function,
`W_PASS_BUDGET` fires, and the function carries a `hbc2js W_PASS_BUDGET`
comment that export reports as `unresolved` kind `passes-skipped`.

`src/passes/ast.ts` is stage B's `tree.ts`: `walk`/`mapExpr`/`mapStmts` (a
read-only visitor and two rebuilding maps), `stmtLists`/`spliceList` (site
enumeration and splice), `freeNames`/`parses`, `identUses`/`identUsesMany`/`registerUses` (one name; many names in one walk; every register, memoised per list — P-1), `defUse` (`rN`
def/use by pre-order statement index), `continuationAfter` (what runs in the
same frame after a nested list ends: enclosing siblings, a whole loop for a loop
body, a reconstructed IIFE's outer statements -- a nested list's own
`slice(end)` is never the rest of the frame; #37634), `liveOnEntry` (#37732: registers a read may see on entry to a list; only an
unconditional plain `rN = e;` that control certainly reaches is a kill, never a
write in an `if` arm, loop body, `try`, `switch` case or IIFE) and its
checker-side companions `newlyLiveOnEntry` (a rewrite exposed a read to an
older value), `exceptionLiveDeletion`/`droppedExceptionLiveWrite` (a deleted
store a `try` handler/finalizer can read: a later overwrite in the same `try`
block is no kill, the code before it may throw; liveaudit-1130), `storeLiveAfter`/`deletedStoreLive` (matcher/checker: may a
store's value be read -- the rest of its list, then `continuationAfter`, then
the exception edge; liveaudit2-1130), `isPure`/`isPureStmt`,
`isHelperCall`, `isSafeIdentifier`, `effectSequence`/
`expressionOnlyCheck` — §4.3's ordered-effects comparison, the whole guard an
expression-only rewrite (one that only changes *how* a value is computed,
never *what is observable while computing it*) needs — and `originOf`/
`opcodeAt` (spec `docs/specs/passes/20-object-literal.md` §3): the emitter's
per-statement bytecode `Origin` stamp, plus a memoised offset->opcode index
over `ctx.cfg`, for the rungs that must tell two opcodes apart *after* the
emitter has lowered both to the same JS node (`PutNewOwnById` — an own-
property define — and `PutById` — a full `[[Set]]` — both print `o.k = v`).
`ast.ts` may therefore import `src/emit/ast.ts`, `src/emit/print.ts`,
`src/emit/origin.ts` and `src/cfg/types.ts`; a pass still may not.

**Base layer** (deepen-liveness-1214; split into five files in
astwalk-split-1215, moved verbatim out of `ast.ts`). Ranked bottom-up, each
importing only lower ranks (`tests/gate/arch/module-layers.test.ts`):
`ast-children.ts` (one-level children: `exprChildren`, `mapExprChildren`,
`jsxParts`/`classParts`/`propParts`, `walkPattern`), `ast-walk.ts` (the
recursion: `walk`, `mapExpr`, `mapStmts`, `mapPattern`), `ast-sites.ts` (the
statement-list structure: `stmtLists`, `continuationAfter`, `spliceList`,
`handlerEndsAbruptly`, `leavesEarly`), `ast-uses.ts` (`identUses`,
`registerUses` and its memo, `isRegisterName`) and `ast-defuse.ts`
(`exceptionLiveRegisters`, `defUse`, `liveOnEntry`, `storeLiveAfter`, ...).
`ast.ts` re-exports the public names (rungs see no change; D12a still allows
only `../ast.ts`). None imports `ast.ts`, so modules behind the facade
(`liveness.ts`) take what they need from them without an `ast.ts` <-> module
import cycle. `tests/gate/passes/facade-layering.test.ts` enforces that no
module `ast.ts` imports or re-exports from imports `./ast.ts` back (shrink-only
allowlist: `scoped-check.ts`).

**Liveness module** (`src/passes/liveness.ts`, re-exported from `ast.ts`;
landing LV1 of the liveness plan). New rung code asks liveness through it, not
through the helpers above: `regDeadAfter(fnBody, list, i, reg)` (true only with
a proof over every path: rest of list, continuation, loop re-entry, exception
edges, sameFrame resume), `regDeadAfterTail` (the rest of `origin` already
rewritten), `liveAfter` (set form), `edit(fnBody, before, after, deleted?)`
(checker oracle, tagged violations `exposed` / `throw-live-drop` /
`store-live` / `throw-live-deletion`, one per legacy checker so a migrating
rung filters to what it checks today) and `uses`. `regThrowLive(fnBody, list, reg)` is the
exception-edge-only question (`exceptionLiveRegisters(...).has(reg)` exactly),
for the rung sites that prove the normal path themselves: they migrate to it
byte-identically (`regDeadAfter` would be stricter and move goldens); it
answers in live polarity and is never a deadness proof. No query takes an options
bag or edge subset; internally a "dead" verdict is a branded value only the
all-edges analysis constructs. In LV1 it is a wrapper over the helpers above;
the all-edges rule itself has one copy, `ast-defuse.ts`'s `liveAfterTail`, which
`storeLiveAfter`, `regDeadAfter`, `regDeadAfterTail` and `liveAfter` all call
(identical answers; `tests/gate/passes/liveness-module.test.ts` holds the edge
table and the construct-corpus differential). A list not identity-reachable
from `fnBody` still gets the legacy answer but is counted
(`livenessStrayQueries`); `setLivenessStrict(true)` (test switches, imported
from `liveness.ts` directly, not re-exported by `ast.ts`) makes it throw
`LivenessUnknownList`; `tests/gate/passes/liveness-stray.test.ts` decompiles a
construct-corpus sample (every `#private` fixture plus every 6th) in strict
mode and asserts zero stray queries from migrated callers.
`tests/gate/passes/liveness-ratchet.test.ts` pins the
rung-private liveness helpers and legacy-helper imports (shrink-only; the
legacy list includes `hoistCrossesLiveThrow`, `handlerEndsAbruptly` and
`leavesEarly`, added on main after LV1).
First caller (LV2): private-fields' `deadAfter` (match) asks `regDeadAfter`
directly, and `deletedStoreLiveAfterGuard` (check) re-keys each deleted store
to the statement liveness is asked after and takes `edit(...)`'s `store-live`
violation; private-fields no longer imports `storeLiveAfter`.
Pre-landing fixes (prelanding-liveness): the corpus differential's oracle is
`tests/support/liveness-legacy.ts`, a frozen copy of the pre-item-2 formulas
(`storeLiveAfter`'s two-step rule and its own `exceptionLiveRegisters`), so a
change to `liveAfterTail` fails it; a deliberate rule change updates that copy
in the same commit. Strict mode also counts two more strays: an `edit`
`deleted` key that is not a statement of `fnBody`'s frame (the legacy helpers
skip it, reading "no violation"), and, inside `applyAstPasses` (which names its
per-iteration snapshot via `setLivenessFrame`), a `fnBody` that is neither that
snapshot nor a function body of its own (only a same-frame sub-list of the
snapshot is stray; a separate function's liveness depends on its own body, so
rebuilt hypothetical bodies are accepted). The `deleted`-key check also runs
in strict mode only. The facade-layering walk skips `import type`/`export
type` edges (erased at runtime). LV3 hardening: an `i` outside `-1..list.length-1` (or not an integer) is a
stray query too; strict throws are counted (`livenessStrictThrows`), so the
sentinel (`tests/support/liveness-sentinel.ts`) reports "threw" even when a
throw inside `rewrite`/`check` reaches it wrapped as `E_PASS_CRASH` (review
F5). The ratchet scanners live in `tests/support/liveness-scan.ts`: the
`regThrowLive` counter counts every use that is not a plain operand of an
`if`/`while` condition or `||`/`&&` (so `!call`, `=== false`, ternaries,
stored-then-negated, `return call` and `as`-aliases all count; review F6), the
direct-import scan strips comments, the helper counter sees arrow helpers and
the odd names (pin 26 -> 36, a widening, not a regression), and legacy names
count through `import * as` and `export {..} from`. The stray sentinel runs
v99/v98 plus the generator/async fixtures at v84/v94/v96 (~3 s each) and the
rn-template bundle (~25 s on a loaded Mac; it makes no framed queries yet, it
guards LV4+). `setLivenessObserver` (not on the facade) feeds
`tools/passes/liveness-census.ts`, which prints per call site the query count
and the counts disagreeing with the frozen oracle in each direction.

## The import boundary (D12a, enforced by `tests/gate/passes/imports.test.ts`)

Files under `src/passes/<name>/` may import **only**:

* `../types.ts`, `../tree.ts`, `../ast.ts`, `../driver.ts` — the framework;
* `../../structure/ir.ts` and `../../structure/verify.ts` — the public tree IR
  and verifier;
* their own siblings inside the pass directory.

Never `src/emit`, `src/cfg`, `src/disasm`, `src/parse`, or another pass. If you
need something from those, it belongs in `src/passes/tree.ts` (stage A) or
`src/passes/ast.ts` (stage B) — both *are* framework and may reach further:
`tree.ts` re-exports `BlockId`, `Instruction`, `writtenRegisters`, and
borrows the emitter's own `conditionFor` so a pass can never disagree with the
printer about a condition's polarity; `ast.ts` may import `src/emit/ast.ts`
and `src/emit/print.ts` for the same reason.

Useful things already in `tree.ts`: `usesOf`, `blocksOf`, `completesNormally`,
`instructionsOf`, `sameShape`, `condInputs`, `valueAtLoopEntry`,
`firstTestHolds`, `items`, `isBreakTo`, `isContinueTo`. `ctx.module` (a
read-only whole-module view — function names, env slot accesses, the deps
verdict when one exists, and spec 34's lazily-computed `babelAsyncSlot` proof, and spec 04 R3j's
lazily-computed `thisFreeSlot` proof from `src/analysis/this-free.ts`) is
available to every rung, stage A or B, by convention read only by the naming
rungs, `jsx-recover`, `babel-async` and `call-shape`.

## The catalogue rule (PL-06)

`catalogue: []` fails the gate. So does a row that does not exist, or whose
Confidence column is not `✅ verified` — `⛔ inferred` and `✅ single-version`
are both refusals (`docs/LOWERING-CATALOGUE.md`'s own confidence key says to
treat single-version as ⚠️). **Measure first: read the
`hermesc -dump-bytecode` at two versions, write the row and its
`docs/lowering/*.md` evidence file, then write the pass.**

Your pass's *spec* depends on which kind it is (D12a): an **idiom** rung's
(one that recognises a Hermes lowering idiom, numbered catalogue rows) is the
catalogue row's `docs/lowering/<idiom>.md` evidence file; a **readability**
rung's (an `R`-numbered row — it recognises no idiom, so it has no
`docs/lowering/*.md` evidence file to point at) is
`docs/specs/passes/NN-<rung>.md`. Both use the same seven sections (Source,
Bytecode, CFG/IR shape, Matcher, Writer, Checker, Version differences) that
spec 07 §3.2 asks for. `docs/specs/passes/00-LADDER.md` is the ladder's
architecture document, not a per-rung spec. That file plus this page is the
whole reading list.

## Running one pass on one fixture

```sh
npm run cli -- tests/fixtures/constructs/04-for-loop-basic/v94.hbc      # all passes
npm run cli -- …/v94.hbc --no-pass for-header                           # all but one
npm run cli -- …/v94.hbc --passes=none                                  # M4 baseline
npm run cli -- …/v94.hbc --emit-tree      # tree IR + `passes=`/`abandoned=` per function
npm run cli -- --list-passes
node --test "tests/gate/passes/*.test.ts"
```

## Testing one rung on one fixture (single-rung harness)

`tests/support/rung.ts` hands a rung the exact tree the production ladder gives it, and nothing else:
`const p = snapshotBefore("<rung>", { construct, v })` (every earlier rung applied, no later one; `p.gatedOut`
when the rung's gate excludes the version), `const r = runRung(p)` (that one rung alone; optional
`{ pass }` swaps in a mutated pass), `runRungAcross(name, construct)` for every version. Assert on
`r.perFunction.get(i)` `{ before, after, applied, abandoned }`, and for stage-B rungs on ONE function's
before/after (`printRungTree`), not the whole text: a parent's snapshot already embeds its finished children.
`printTree` does not print stage-A `form` annotations; walk the tree for `loop.form`. Migrate an old
`decompile(..., { passes: { skip/only } })` rung test when you touch it; examples: `tests/gate/passes/rung-examples.test.ts`,
`call-shape-late.test.ts`, `for-of.test.ts`, `destructure.test.ts`.

## Checklist for a new pass

1. Catalogue row `✅ verified` at ≥2 versions + its `docs/lowering/*.md`.
2. `src/passes/<name>/{index,match,rewrite,check}.ts`; registry line.
3. Unit tests on hand-built trees (`tests/gate/passes/synth.ts`): ≥1 positive,
   ≥2 negative, ≥1 site the `check` refuses.
4. Red→green on the `targets` fixtures at all five HBC versions, plus their
   `.obf` variants through the hardened tier.
5. `npm test` green, and `--passes=none` still byte-identical to the baseline.
6. The catalogue row's Pass column, in the same commit.
