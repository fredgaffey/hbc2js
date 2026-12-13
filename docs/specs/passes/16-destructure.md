# 16 — `destructure` (stage B, catalogue row **22**)

Reading list: `src/passes/README.md`, this file. Nothing
else. Batch 3; runs after `expr-rebuild`, `global-access`, `call-shape`,
`default-params`; before `spread-rest` and `var-naming` (§7).

**This spec supersedes the ladder one-liner.**
Ladder §1.2 row 22 said "straight-line `IteratorBegin/Next` + `ensureObject` +
`GetById` fan-out"; P-3 said the idiom arrives as nested `if`/`else` with empty
consequents. Both are wrong about the shape the matcher actually sees. Measured
on the committed fixtures at v94 *and* v99 (`npx tsx src/cli.ts
tests/fixtures/constructs/37-destructuring-array/v94.hbc --no-pass var-naming
--no-pass fn-naming`, same at v99, same for 38/39): the idiom is **one labeled
block per bound array element and per defaulted object property**, each with a
tail `break` — the same labeled-block family P-8 found for `default-params`.
Plain (non-defaulted) object properties are bare `GetById` statements with no
block and no guard at all. §2 pastes the observed IR.

## 0. Before you write code: row 22 is single-version

`docs/LOWERING-CATALOGUE.md` row 22 is `✅ single-version` (v94 only), which
PL-06 refuses. The v99 shape is confirmed below — same idiom, cosmetic
register-copy differences (§2.6) — but the implementer must still re-read
`hermesc -dump-bytecode` for `37`/`38`/`39` at v94 and v99, add the v99
evidence to `docs/lowering/destructuring.md`, and flip the Confidence column
to `✅ verified` in the same commit as the pass.

## 1. Purpose

Turn the per-element iterator-protocol blocks and the per-property `GetById`
fan-out back into destructuring assignments.

Before (`37-destructuring-array` v94 `fn#1` `firstTwo`, after batch-1 passes +
`default-params`; v99 differs only as §2.6 describes):

```js
function _fn1(a1) {
  let r0, r1, r2, r3, r4, r5, r6;
  let __t;
  L0: {
    r6 = undefined;
    __t = __hbc_iterBegin(a1);
    r0 = __t[0];
    r4 = __t[1];
    __t = __hbc_iterNext(r0, r4);
    r1 = __t[0];
    r0 = __t[1];
    r3 = r0 === r6;
    r2 = undefined;
    if (r3) { break L0; }
    r2 = r1;
    break L0;
  }
  L1: {
    r1 = undefined;
    if (r3) { break L1; }
    __t = __hbc_iterNext(r0, r4);
    r5 = __t[0];
    r0 = __t[1];
    r4 = r0;
    r4 = r4 === r6;
    r1 = undefined;
    r3 = r4;
    if (r4) { break L1; }
    r1 = r5;
    r3 = r4;
    break L1;
  }
  L2: {
    if (r3) { break L2; }
    __hbc_iterClose(r0, false);
    break L2;
  }
  r0 = r2 + ":" + r1;
  return r0;
}
```

After (`var-naming` renames later):

```js
function _fn1(a1) {
  let r0, r1, r2;
  [r2, r1] = a1;
  r0 = r2 + ":" + r1;
  return r0;
}
```

The written form is a **destructuring assignment to registers**, never a
`let`/`const` declaration — the registers are already declared, and D14 forbids
inventing per-binding declarations the bytecode does not have. An
object-pattern assignment in statement position is parenthesised
(`({ a: r5 } = r3);`) or the emitter's statement printer must do it; a naked
`{` starts a block and `parses` will catch the mistake.

## 2. Baseline shapes (measured, v94 and v99)

All shapes below were read from decompiler output at both versions with
`--no-pass var-naming --no-pass fn-naming` on `37`, `38`, `39`. Registers are
examples, not fixed slots.

### 2.1 Array pattern: the element unit

Iteration state is three registers: `rIter` (the iterator, `undefined` once
done), `rNextFn` (the cached `next`), `rDone` (the done flag), plus `rU`
holding literal `undefined` (or inline `undefined` literals). The prologue —
`__t = __hbc_iterBegin(SRC); rIter = __t[0]; rNextFn = __t[1];` — is fused
into the first element's block. Each element `k` is one labeled block, in one
of two commit styles:

**(a) direct commit** (`firstTwo`, above): the element's target register is
assigned inside its own block — `rT = undefined; if (rDone) break Lk;
…iterNext…; rT = value; break Lk;`.

**(b) staged commit** (`37`'s top-level `[a, b = 99, , d, ...rest]`): a shared
staging register `rStage` carries the value out of block `k`, and block
`k + 1`'s **first statement** commits it — `Lk+1: { rTk = rStage;
rStage = undefined; if (rDone) break; … }`. The matcher must accept both; the
commit of element `k` living at the head of block `k + 1` is the single most
counter-intuitive fact about this idiom and the reason "one contiguous run per
destructuring" (P-9) is the wrong mental model.

The step inside a block is always:

```js
__t = __hbc_iterNext(rIter, rNextFn);
rV = __t[0];
rIter = __t[1];
rDone2 = rIter === rU;      // possibly via a copy: r4 = r0; r4 = r4 === r6;
rDone = rDone2;             // done flag re-threaded, register may rotate
if (rDone2) { break Lk; }
<commit or stage rV>
```

### 2.2 Defaults inside an array pattern

`b = 99` (37, top level) nests labels: after staging, an inner block breaks to
the *outer* label when the value is present —

```js
L1: { L2: { L3: {
  r5 = r15;                 // commit of element 0 (style (b))
  r15 = undefined;
  if (r2) { break L3; }     // done → default applies
  …iterNext, done recompute…
  if (r19) { break L2; }
  r15 = r18;                // got a value
  break L3;
}
  r18 = r15;
  if (r18 !== r9) { break L1; }   // value !== undefined → keep it
  break L2;
}
  r15 = 99;                 // the default
  break L1;
}
```

The default guard is the same `!== undefined` idiom `default-params` matches
(rows 22/24 share the guard, per ladder §2), but against the *staged element
value*, with labeled breaks instead of an if/else.

**Implementation note (BUGS.md 2026-09-02, closed for the direct-commit
case).** The matcher accepts a per-element default in the direct-commit style
(`sumPair([a = 0, b = 0] = [])`, `39-destructuring-params`, function-body
scope — not wrapped in a `__pc` region at v84/v94/v96): element 0 (fused with
the prologue) nests two labels (`Lo`/`Ld`, `Ld` doing double duty as the
step-and-both-checks block since there is no earlier element to early-skip
for); a later element nests three (`Lo`/`Ld`/`Ls`, `Ls` doing the early
prevDone-skip-or-step, `Ld`'s own tail the `!== U` check, `Lo`'s own tail the
default). See `src/passes/destructure/match.ts`'s
`parseDefaultedPrologueBlock`/`parseDefaultedElementBlock`. The example above
(`b = 99`, top-level, **staged**-commit) is unreachable in v1 regardless of
this fix — every top-level site is refused by precondition 6
(`pc-tracked-region`, §8 Q1) — so the staged-commit-plus-default combination
stays unimplemented and untested; the matcher refuses it (`broken-threading`,
since a staged head does not parse as the plain `rV = undefined;` reset the
direct-commit grammar expects) rather than mis-rewriting it. v98/v99 wrap
`sumPair`'s own pattern in a `try`/`catch` region (measured directly, not
predicted by this section) and are refused the same way, correctly.

**Nested compound elements (BUGS.md 2026-09-02 follow-up, measured
2026-09-05).** A default nested *inside* a compound element — `[a = 1,
[b = 2]] = xs` (element 1 is itself an array pattern), `[{x = 3}] = ys`
(element 0 is itself an object pattern) — is a different shape from the
per-element default above: it requires `ArrayElement.target` to recurse into
a `Pattern` rather than stay a bare register, which `match.ts` does not do.
Measured directly (`70-destructure-nested-default`) at every version
(v84/v94/v96/v98/v99), in statement-assignment position and in a
function-parameter-default position: as soon as an array element is itself a
compound pattern, Hermes wraps the *whole* destructuring in the same
`__pc`-tracked region rest (§2.4) uses — even with **no default anywhere in
the pattern** (`[{x}] = ys;` alone triggers it), because the inner
extraction can throw and the outer iterator's close must stay
exception-safe. Precondition 6 (`pc-tracked-region`) therefore already
refuses the whole site correctly, before the missing recursive-target code
path would ever run — this is the same "inherently pc-tracked" class as
rest, not a matcher gap; the sound extension is the same §8 Q1 follow-up
(match the region including its handler), not a change scoped to this rung.

### 2.3 Holes and the close block

An elision is a block that advances the iterator and never commits
(`L5` in 37: `rStage = undefined; if (rDone) break; …iterNext…;
rStage = rV;` with no following commit read). After the last element a close
block runs `IteratorClose` only if the iterator was not exhausted:

```js
L2: {
  if (rDone) { break L2; }
  __hbc_iterClose(rIter, false);
  break L2;
}
```

When the pattern ends in a rest element there is no close block (the rest loop
exhausts the iterator).

**Implementation note (BUGS.md 2026-09-02, hole-by-shape closed 2026-09-05).**
Measured on `65-destructure-hole-rest`'s `skipMiddle` (function-body scope,
plain-assignment form — a `const`/`let [..] =` *declaration* form hits an
unrelated v84 TDZ-init quirk that fuses `__hbc_empty` bookkeeping into the
array pattern's own prologue block): a hole is *structurally* indistinguishable
from a kept staged-commit element (both stage into a shared register and end
in an unconditional `break`); the matcher (`match.ts`'s `resolvePending`)
disambiguates only by *use* — a following block's `real = stage;` header
commits it (kept), the stage register is read again before being redefined
even with no such header (kept, direct-commit style — `firstTwo`'s `p`/`q`),
or the stage is provably dead from that point on (`isDeadFrom`, a defUse
reachability check) — a hole. This also required recognising that **the
close block itself may carry the pattern's last position's commit at its own
head** (`parseCloseBlock` extended to accept an optional leading
`real = stage;`), a shape no previously-measured fixture needed (`firstTwo`'s
last element always committed directly). v84/v94/v96 accept the hole this
way; v98/v99 lower the same hole through a genuinely different shape (an
early-guard flag-copy whose *target* is itself aliased again to feed the
`iterNext` call's `rNextFn` argument directly, and no stage write at all) that
this rung does not parse — refused (`broken-threading`), not mis-rewritten.
See `docs/lowering/destructuring.md`'s "Holes and rest at function-body
scope" section for the measured IR.

**v98/v99 holes (destr-1130).** The "different, unhandled shape" above is
now matched. v98/v99 give a hole its own block that steps the iterator and
**discards** the value — `[flag copies]; if (done) break L; __t =
__hbc_iterNext(it, next); __t[0]; it = __t[1]; [it copies]; done' = it ===
u; break L;` (or writes it to a register dead from there on) — with no
second guard and no commit (`parseHoleBlock`). A *leading* hole fuses into
the prologue: `__hbc_iterBegin`, the discarded first step, then element 1's
full element-block body in the same labeled block (`parseHolePrologueBlock`).
The close block may copy the iterator first (`r0 = r1;
__hbc_iterClose(r0, false)`); its argument must now be the threaded
iterator (or a copy) and `false` — previously unchecked. `threadingIntact`
additionally refuses a run where `rIter` is written other than by a tuple
read, or `rNextFn` is rewritten before the run's last `__hbc_iterNext`
(v98/v99 recycle it as scratch after the last step). Fixture
`520-destructure-holes-all-versions` (leading, double, trailing, middle
holes over logging iterables) is recovered at all five versions. A trailing
hole prints with its own comma (`[a, ,] = xs`): the printer previously
emitted `[a, ] = xs`, i.e. `[a]`, one iterator step short — a miscompile at
v84/v94/v96 for any pattern ending in a hole.

### 2.4 The rest element (this rung owns it — see §7)

`...rest` is an **inline index-append loop**, not a helper call:

```js
L6: {
  r3 = r15;                  // commit of the previous element
  r18 = new Array(0);        // the rest array
  r15 = 0;                   // append index
  if (r2) { break L6; }
  while (true) {
    __t = __hbc_iterNext(r1, r16);
    r20 = __t[0]; r1 = __t[1];
    …done recompute…; if (r19) { break L6; }
    r19 = r15;
    try {
      r18[r19] = r20;
      r15 = r19 + r17;       // r17 = 1
      continue;
    } catch (_exc0) { … __hbc_iterClose(r1, true); throw r0; }
  }
}
```

At top level this variant is wrapped in the module's `__pc` exception-region
machinery; §4's `pc-tracked-region` refusal applies (v1 scope, §8 Q1).
`__hbc_b_arraySpread` never appears in a destructuring — the helper-call
spreads belong to `spread-rest` (spec 17), and the two rungs' shapes are
disjoint (§7).

**Implementation note (BUGS.md 2026-09-02, measured 2026-09-05, confirms §8
Q1 rather than narrowing it).** `65-destructure-hole-rest`'s `headAndTail`
puts `[h, ...t] = xs` at **function-body** scope, not top level, and it is
*still* refused: `__pc` writes appear inside the rest loop's own printed
body at every version (13 at v84/v94/v96, 3 at v98/v99, never zero) —
confirmed by direct grep, not inferred from the top-level case. The `try`/
`catch` this section documents is inherent to the rest lowering's own abrupt
-completion handling (`IteratorClose(it, true)` on a throw from the append),
not an artifact of the module wrapper's exception machinery as the original
§8 Q1 wording implied. Array rest therefore has **no reachable v1 site at
all** — the sound extension is exactly what §8 Q1 already names (matching
the region including its handler against the canonical abrupt-close
expansion, after batch-4 `try-clean`), now with direct evidence instead of
an inference from the top-level case alone.

**Recovered (destr2-1130).** Function-body array rest after at least one
element is now matched including its region — see §8.1 for the rules.

### 2.5 Object patterns

Measured on `38`/`39` at v94 and v99:

* **Plain property** — a bare member read, no block, no guard:
  `r5 = r3.a;` (renamed bindings look identical: `{ a: renamedA }` is just
  `r5 = r3.a`). A run of plain properties is a run of consecutive `GetById`s
  off one source register.
* **Defaulted property** — one labeled block; plain reads that precede it in
  pattern order may sit inside the same block, before the guard
  (`greet` at v94: `L1: { r1 = r2.name; r2 = r2.greeting;
  if (r2 !== r3) { break L1; } r2 = r0; break L1; }` where `r3` holds
  `undefined` and `r0` the default `"Hello"`; v99 `makeUser` identical shape
  with a call default: `r4 = globalThis.defaultFactory; r2 = r4;`).
* **Nested pattern with default** — chained blocks
  (`{ nested: { deep = D } = {} }` is one block guarding `.nested` with
  default `{}`, then one block guarding `.deep` with default `D`).
* **Rest property** — the 3-argument helper form: an excluded-keys object
  literal whose plucked keys map to `0`, then
  `rT = __hbc_b_copyDataProperties({}, rSrc, rExcluded);`
  (`38`: `r4 = {}; r4.x = 0; r6 = __hbc_b_copyDataProperties({}, r5, r4);`).
  The **3-argument** form is this rung's; the 2-argument form is
  `spread-rest`'s object-spread (§7).
* **Computed keys** — `{ ['computed' + 'Key']: v }` is constant-folded by
  Hermes into a plain `GetById`. The pattern is unrecoverable and nothing
  should try: a plain member read stays a plain member read (refusing is
  correct output here, not a gap).
* **`ensureObject`** (the ladder's one-liner mentioned it) does not survive to
  stage B as a helper call on these fixtures; the null/undefined TypeError is
  implicit in the member read. Do not match on it; if the implementer's dump
  re-read finds a version where it does surface, record it in
  `docs/lowering/destructuring.md` and add a rule then.

### 2.6 Version differences

| | v94 | v99 |
|---|---|---|
| element block structure | as above | identical |
| done recompute | `r3 = r0 === r6` direct | often via a copy: `r7 = r3; r2 = r7 === r1; r0 = r2` |
| `undefined` operand | dedicated register (`r6`) | dedicated register (`r1`), sometimes reused as the object-default guard operand too |
| default-params interaction | `greet`'s `= {}` param default already rewritten (`function _fn1(r2 = {})`) | `default-params` did **not** fire on `38`/`39` (prologue `L0: { r1 = arguments[0]; … }` remains) — see §8 Q2 |
| everything else | identical | identical |

Neither difference is a version test; the matcher accepts both everywhere.

## 3. AST the rung owns

**May match/rewrite:** a run of sibling statements in **one** statement list —
labeled blocks (array elements, defaulted properties), bare member-read
statements (plain properties), the excluded-keys literal + 3-arg
`__hbc_b_copyDataProperties` pair (object rest), and the trailing close block.
The rewrite replaces the run with one destructuring-assignment statement.

**Must not touch:** statements outside the captured run; any block containing
a `__pc` or `__exc` write (refuse `pc-tracked-region`); any `try` statement
except the rest loop's own catch when the whole rest unit is matched (§8 Q1
keeps even that out of v1); `__hbc_b_arraySpread` / 2-argument
`__hbc_b_copyDataProperties` / `__hbc_b_copyRestArgs` sites (spec 17's);
`for`-of loop forms (stage A owns iteration that feeds a loop body); a labeled
block whose label is targeted by any `break` outside the run.

### Framework prerequisite F16 (`src/emit/ast.ts` + `print.ts`)

The AST has no pattern nodes. Add:

```ts
export type PatternElement =
  | { readonly k: "pel"; readonly target: Pattern; readonly init?: Expr } // element/property value
  | { readonly k: "hole" }
  | { readonly k: "prest"; readonly target: Pattern };                    // ...rest
export type Pattern =
  | { readonly k: "pid"; readonly name: string }                          // a register today
  | { readonly k: "parr"; readonly elements: readonly PatternElement[] }
  | { readonly k: "pobj"; readonly props: readonly { key: string; value: PatternElement }[] };
```

plus one expression form `{ k: "destructure", pattern: Pattern, source: Expr }`
printed as `<pattern> = <source>` (assignment precedence; object patterns
parenthesised in statement position). `walk`/`mapExpr` recurse into `init`
sub-expressions; `freeNames` counts `pid` names as **written** (they are
assignment targets, not bindings); `effectSequence` records a `destructure`
node as its **canonical expansion** (§6) — getting this wrong is the one way
the rung can fire and then be abandoned by its own checker; `scope-check`
treats `pid` names like any other assigned identifier. `var-naming` must
rename `pid` names with the same machinery as plain `ident`s (one shared
walk, not a second implementation).

## 4. Matcher

Site = one statement list `L`. Scan for the first array unit or object unit
not yet rewritten (idempotence is structural: the rewrite's output contains no
`__hbc_iterBegin`/`__hbc_iterNext` and no 3-arg `copyDataProperties`, so
`match` returns `null` on it — PL-08).

**A — array pattern.** Anchor: a labeled block whose body contains
`__t = __hbc_iterBegin(SRC)` followed by the first element step (§2.1).
From the anchor, greedily consume consecutive sibling labeled blocks that
parse as element units (either commit style, defaults per §2.2, holes per
§2.3, at most one trailing rest unit per §2.4), then an optional close block.
Record for each element: target register (or none for a hole), default
expression (or none), and the identities of `rIter`/`rNextFn`/`rDone`/`rU`
threading through. Preconditions, all recomputed in `check`:

1. **State threading.** Every block reads the *same* `rIter`/`rNextFn` pair
   the prologue produced (modulo single-write register copies), and every
   done-flag write is `rX === U` of the fresh `rIter`; the flag register may
   rotate but its value must be the previous block's flag on the
   `break`-early path. Anything else → stop the scan at the previous block (a
   prefix is *not* a valid smaller match here, unlike `default-params`: a
   partial array pattern changes how many times the iterator is advanced —
   refuse the whole unit, `broken-threading`).
2. **`U` is undefined.** Inline literal, or a register whose only write in
   the function is literal `undefined` (`identUses` write count, `nested ===
   0`); otherwise refuse (`not-undefined-guard`).
3. **Targets are registers.** Each commit target matches `/^r\d+$/` and has
   `nested === 0` in the run; member-expression targets (`[o.a] = x`) have
   not been observed — refuse (`non-register-target`) and record, per §8 Q3.
4. **Defaults are collapsible.** Each default body collapses to one `Expr`
   exactly as spec 15 §5 does (single assignment, or an all-`expr` run →
   `seq`); its free registers may only be earlier targets of this same
   pattern, the pattern's own state registers, or enclosing-scope names;
   otherwise refuse (`default-reads-body-state`).
5. **No escaping labels.** No `break`/`continue` in the run targets a label
   outside the run; no label in the run is targeted from outside
   (`label-escape`).
6. **No `__pc`/`__exc`/`try`** anywhere in the run (`pc-tracked-region`) —
   this excludes the rest-loop variant and every top-level site inside the
   module wrapper's exception regions in v1 (§8 Q1); the four function-body
   sites (`firstTwo`, `sumPair`, `makeUser`, `greet`) all match.
7. **Dead machinery.** After the run, `rDone`, `rStage`, the `__t` reads and
   `rNextFn` are not read before being rewritten (`defUse`); `rIter` is not
   read after the close block. Otherwise refuse (`state-escapes`).
8. **Close discipline.** A close block is present iff the pattern has no rest
   element; its guard flag is the final `rDone` (`close-shape`).

**O — object pattern.** Anchor: a labeled block matching the defaulted-
property shape (§2.5) — `rT = rSrc.key; if (rT !== U) { break L; }
…default…; break L;` — or a 3-arg `copyDataProperties` statement. Extend
backwards and forwards over consecutive sibling statements that are plain
`rX = rSrc.key` reads off the same `rSrc`, more defaulted-property blocks on
`rSrc`, and at most one rest unit (`rEx = {}` + `rEx.k = 0` stores + the
3-arg call). Preconditions: 2–5 above, plus:

9. `rSrc` is not written inside the run except as its own last plain read's
   target (`greet` v94 reuses `r2` as both source and target of `.greeting` —
   legal only on the **final** read; anywhere else, `source-clobbered`).
   "Written" counts every write in the statement, including one nested in a
   defaulted block: a nested-object default `r: { p: z = 5 } = {}` lowers its
   outer default into the source register itself (`L: { r1 = r1.r; if (r1 !==
   u) break L; r1 = {}; }`) and reads `p` off the new `r1`; fusing both blocks
   read `p` off the outer object (gen1-1214, fixture 1120, every version).
10. For the rest unit: the excluded-keys literal's keys are exactly the
    pattern's plucked keys, every value is `0`, the object is built
    immediately before the call and never read again (`rest-exclusion-shape`);
    the call's first argument is a fresh `{}`; its result register is the
    rest target.
11. A pattern with **zero** defaulted properties and **zero** rest is refused
    (`plain-reads-only`): a run of bare member reads is indistinguishable
    from ordinary property access, and inventing a pattern there is styling,
    not recovery. (This is why `computedVal` and simple `{x}` reads stay as
    member reads — correct, per §2.5.)

## 5. Writer

Build one `destructure` statement from the recorded elements/properties, in
pattern order: array → `{k:"parr"}` with `pel`/`hole`/`prest` elements; object
→ `{k:"pobj"}` with `key` strings and `pel` values (nested patterns recurse).
`source` is the observed `SRC`/`rSrc` expression node, reused by reference.
Delete every statement of the matched run; splice the one new statement at the
run's start. Then drop from the function's `let` declarations any register
that no longer has a use (the P-8 `pruneRegisterDecls` note in `docs/BUGS.md`
applies here too — a register may now be live only inside a default).

Defaults are spliced as `pel.init`, reusing the exact collapsed `Expr` nodes —
never rebuilt. Object rest emits `...rTarget` as the final property.

## 6. Checker

Class: **expression-only** (ladder §4.3), via **recompute-and-diff**: the
checker rebuilds what the matched run *must have looked like* from the
rewrite's output and diffs effect sequences — it never trusts a byte of match
data (the mutation-testing lesson behind spec 15 §6).

1. **Canonical expansion.** Implement `expand(destructureStmt) → Stmt[]`, the
   writer's inverse: for an array pattern emit the JS-spec evaluation order —
   `iterBegin(source)`; per element: iterNext-if-not-done, done recompute,
   default guard when `init` present, commit; hole: advance only; rest:
   append loop; close-if-not-done when no rest. For an object pattern: one
   member read per property in order, default guard per `init`, excluded-keys
   + 3-arg `copyDataProperties` for rest. Then require
   `effectSequence(expand(after-stmt))` **deep-equals**
   `effectSequence(matched run in before)`. Effects (helper calls, member
   reads — getters are effects — member writes in the rest loop, default-body
   calls) survive; the version-cosmetic register copies, `undefined` resets
   and flag re-threads are pure and vanish on both sides, which is exactly
   why the diff is sound where a syntactic diff would be version-brittle.
2. Recompute every §4 precondition (1–11) against `before`.
3. `after` is `before` with the run replaced by exactly one statement;
   nothing outside the run moved (`before.length - runLength + 1 ===
   after.length`, and the flanks are reference-equal).
4. Each commit register appears in `after`'s pattern exactly once, in the
   position §4 recorded; each default `init` is reference-equal to the
   collapsed expression in `before`.
5. No matched-run label is referenced anywhere in `after` (`freeNames` has no
   label tracking, so walk for `break`/`continue` targets explicitly).
6. The driver's `parses(fnBody)` — the backstop for F16's printer, and the
   test that catches an unparenthesised object pattern.

**D14 / semantics.** The mapping is exact where the matcher accepts, and each
clause is an acceptance condition, not a hope:

* **Iterator protocol.** JS array destructuring: `GetIterator` once, one
  `IteratorStep` per element (skipped once done), holes advance, rest loops
  to exhaustion, `IteratorClose` iff not done. That is block-for-block the
  §2.1–2.4 machinery; the `expand` in check 1 *is* this list.
* **Defaults** fire iff the stepped value is `undefined` (or the step was
  done) — the `!== undefined` guard on the staged value, exactly.
* **Abrupt completion.** JS closes the iterator if a default/target
  evaluation throws. Hermes emits a try region (with `__pc`) exactly at
  sites where a default can throw, and elides it where it cannot
  (`sumPair`'s `= 0`); precondition 6 refuses every site *with* a region, so
  the rewrite is only ever applied where Hermes itself proved no abrupt path
  exists. The v1 cost is coverage (top-level sites), not soundness.
* **Object property reads are ordered effects** (getters, Proxies): plain
  reads keep their order and count in the pattern; precondition 11 means a
  rewrite only happens where a default or rest proves destructuring
  actually happened.
* **Object rest** copies own-enumerable keys minus the plucked ones —
  `CopyDataProperties` with excluded keys, the observed 3-arg helper,
  matching JS `...rest` semantics including later-key-wins and
  null-prototype result absence (the helper starts from `{}` — same as JS).
* **No declarations.** The rewrite assigns to existing registers; TDZ,
  `const`-ness and per-iteration binding questions never arise (D14).

## 7. Ordering, refusals, fixtures, metrics — and the `spread-rest` boundary

**Ordering.** `stage: "B"`, `after: ["expr-rebuild", "global-access",
"call-shape", "default-params"]`, `before: ["spread-rest", "var-naming"]`.
`default-params` first is ladder §2's rule (the `= {}` parameter default must
already be in the parameter list where it fired — §8 Q2 covers where it
didn't). `var-naming` last so pattern targets are named once.

**The `...` boundary (resolves the P-9 overlap question).** The two rungs'
shapes are disjoint, and this spec fixes the ownership:

| `...` site | Lowering | Owner |
|---|---|---|
| array-pattern rest `[..., ...r]` | inline iterNext/index-append loop (§2.4) | **destructure** |
| object-pattern rest `{..., ...r}` | **3-arg** `__hbc_b_copyDataProperties` | **destructure** |
| array/call spread `[...x]`, `f(...x)` | `__hbc_b_arraySpread` (+ `__hbc_b_apply`) | **spread-rest** |
| object spread `{...o}` | **2-arg** `__hbc_b_copyDataProperties` | **spread-rest** |
| rest parameter `(...r)` | `__hbc_b_copyRestArgs(arguments, k)` | **spread-rest** |

The 3-vs-2 argument count on `copyDataProperties` is the load-bearing
discriminator; both matchers must assert it and each must carry a negative
unit test built from the *other* rung's shape. `spread-rest` declares
`after: ["destructure"]` (spec 17 §7) so the pipeline order is a stated fact
rather than a coincidence of registry order — not because either matcher
depends on the other having run.

**Refuse (per-site, distinct reason strings):** `broken-threading`,
`not-undefined-guard`, `non-register-target`, `default-reads-body-state`,
`label-escape`, `pc-tracked-region`, `state-escapes`, `close-shape`,
`source-clobbered`, `rest-exclusion-shape`, `plain-reads-only`.

**Fixtures (red→green).** `targets: ["37-destructuring-array",
"38-destructuring-object", "39-destructuring-params"]`, all five HBC versions
plus `.min`/`.obf`. Unit tests on hand-built lists
(`tests/gate/passes/synth.ts`): positives for direct-commit and staged-commit
array units, an array default, a hole, an object default block with leading
plain reads, a nested object default, object rest; negatives for a 2-arg
`copyDataProperties` (spread-rest's), an `__hbc_b_arraySpread` run, a run
containing a `__pc` write, a broken done-flag thread, a plain-reads-only
object run; ≥1 site the `check` refuses.

**Corpus metric** (`tools/passes-metrics.mjs`): count of `__hbc_iterBegin`
calls *outside a `for`-of loop form* plus 3-arg `copyDataProperties` calls
remaining in printed output. **Floor: every function-body destructuring in
37/38/39 rewritten at all five versions × base/`.min`/`.obf`** (the
`firstTwo`/`sumPair`/`makeUser`/`greet` class), and **≥ 50 %** of all
destructure sites across `tests/fixtures/constructs/**` (top-level
`pc-tracked-region` refusals cap this until batch-4 `try-clean`; the refusal
histogram must show `pc-tracked-region` as the dominant
reason, anything else investigated). Zero fixture verdict moves; PL-09 holds;
`--passes=none` byte-identical.

**Estimated size:** ~350 lines across `match/rewrite/check`, ~120 lines F16
(`ast.ts`/`print.ts`/`scope-check.ts`), ~300 lines of tests.

## 8.1 Destructuring inside a pc-tracked region (answers §8 Q1, destr2-1130)

**What the region is.** The emitter models Hermes's exception table with a
cursor: every block inside a function that has any handler starts with
`__pc = n`, and each `catch` opens with `if (!(__pc >= lo && __pc <= hi))
throw e; __exc = e;`, so it acts only for throws from its own pc range.
At pass time *every* block of such a function carries stores (try-clean
deletes the unobserved ones later), which is why precondition 6 used to
refuse whole functions, not just regions.

**When it is the standard protocol.** JS `[…, ...t] = it` must
`IteratorClose(it)` on abrupt completion while the iterator is not done.
Hermes's array-rest lowering guards exactly one statement — the append
`arr[i] = v` onto the fresh `new Array(0)` — with a handler that is
exactly *rethrow foreign pcs; `__exc = e`; if not done,
`__hbc_iterClose(it, true)`; rethrow*. That is the protocol, verbatim,
and the guarded store cannot throw, so the recovered `[h, ...t] = xs` is
exact either way.

**Rules (all re-checked by `check` via the recomputed match).**
R1 `__pc` stores in the run are *inert* — viewed out by the matcher and
compared away in the effect diff — iff the run is not inside any try
(block, handler or finalizer) and every try in the function opens with
its own entry store (no handler can observe a store the run made).
R2 the rest unit's try block is exactly `__pc = k; arr[i'] = v; __pc =
k'; i = i' + one; continue;`. R3 its guard range is exactly `[k, k]`.
R4 its handler is exactly the protocol above, the close argument the
threaded iterator (or a copy), the done test a flag of the loop's own
step. R5 the step `one` is literal `1`, or a register written `= 1` in the
rest block, or (v84/v94/v96) hoisted into the prologue's leading loads,
written only `= 1` in the run and read nowhere outside it. The in-block step register is a scratch
register like the index: it must not be read after the run before a
redefinition (fixture 631). R6 anything
else stays `pc-tracked-region`: top-level sites (member targets; each
target store has its own region, nested to the end of the module body),
regions guarding a default or a nested compound element, and `[...t] =
xs` alone (no element block: hermesc inlines the loop exit into the
function's tail). Fixture `521-destructure-pc-region`.

**After stage-A `try-tail` (pcclean-1130, spec 22 §8).** `try-tail` runs
before this rung and hoists the rest unit's bump + `continue` (outside the
region, and `+` can throw) out of the try, since the protocol handler always
rethrows. R2 therefore accepts three layouts of the same unit: (a) the one
above; (b) `try { __pc = k; arr[i'] = v; } catch {..} i = i' + one;
continue;` (the bump's store is viewed out by R1); (c) as (b) once the
emitter printed no guard and try-clean deleted every unobserved store:
`try { arr[i'] = v; } catch (e) { __exc = e; ..}` — the lexical try then
guards exactly the append, which is what R3's `[k, k]` proves for (a)/(b).
A store-less try with a guard is refused. The checker re-derives from the
run whether the handler still opens with the guard and drops the guard's
`throw` from the expected effect sequence when it does not. Rejected: making
`try-tail` decline the protocol (it loses the guard removal when this rung
refuses, R6) or reordering (try-tail is stage A, this rung needs stage-A
structure plus expr-rebuild). Side effect, fixture 70: with the close block
hoisted, `nestedObjectDefault`'s inner `{x = 3}` sits in a store-free try
body and the object matcher recovers it; the compound array pattern stays
refused.

Measured (whole-bundle printed output, before → after):
react-navigation example `= __hbc_iterBegin(` 432 → 426, array patterns
47 → 53; rn-template 3 → 3 (all top-level, R6).

## 8.2 Captured-binding targets and next-method aliases (destr3-1130)

**Refusal census** (react-navigation example, instrumented matcher, one
record per anchor block): no prologue shape at all 270 (mostly enclosing
blocks that merely contain a site, plus prologues preceded by unrelated
loads), *tail shape* 56, OK 57, non-register target 35, pc-region not
inert 9, close shape 9, hoisted constant 3, other 9. rn-template's three
sites are `for…of` loops, not patterns (not this rung's domain).

**Captured-binding targets.** An element whose commit stores into a named
binding the emitter declared (a closure-captured `_eN_k`, a named local;
never an emitter `__` name) is matched like a register target. JS
`[a, b] = it` performs each element's PutValue after that element's step
(and default) and before the next step; hermesc's staged commit
(`a = rStage` at the head of the following block, or in the close block
before `IteratorClose`) is exactly that order. A named store is visible
to closures a user `next()` could call, so `check`'s expansion emits the
element's assignment at its protocol position and the effect diff compares
it; for a register target the store is invisible and the diff is
unchanged. The rest element's target stays register-only (its array is
filled after the binding would be written). Fixture
`522-destructure-captured-targets`.

**Next-method alias.** hermesc may copy the next-method register into a
scratch register for one step (`rX = rNext; __t = __hbc_iterNext(rIt,
rX)`). The copy is a register move read only by that step; `rX` joins the
state-escapes set (no read after the run before a redefinition).

Measured (whole-bundle printed output, before → after): react-navigation
example `= __hbc_iterBegin(` 426 → 393, `__hbc_iterNext(` 826 → 759, array
patterns 53 → 86 (the alias alone: 426 → 425); rn-template 3/4/0 unchanged.

## 8.3 Loop/label-body context and peeled leads (destr4-1130)

**Census** (`tools/passes/destructure-refusals.ts`, react-navigation
example; one record per *anchor*, a labeled statement whose own top-level
body holds `__hbc_iterBegin`, so enclosing blocks are no longer counted):
matched 199, anchor block runs other statements before the begin 264
(unrelated loads, TDZ checks, lit loads), begin first but refused later 24;
check failures: "unparseable output" 52, label-escape 19.

**Unparseable output** was the context-free parse check: a loop or label
body that leaves by a bare `continue` or `break L` to an enclosing label
never parses alone. `check` now uses the framework's `parsesInContextOf`
(the context is derived from `before`, so `after` gains no label or loop).

**Peeled lead.** `L: { S...; it = __hbc_iterBegin(x); ... }` is
`S...; L: { it = ...; ... }` when no `S` breaks or continues to `L` (a
labeled block intercepts only its own label) and none is a declaration
(the block scopes it). The matcher retries a failed anchor with that prefix
viewed out; the writer re-emits it verbatim before the pattern; `check`
re-verifies the prefix, the label/declaration conditions, the verbatim
re-emission, and includes the lead in the expected effect sequence.
Remaining: prologues whose loop-variable copies hermesc interleaves after
the first step (`skip` in fixture `523-destructure-loop-context` stays
lowered) and the now-dominant check refusal label-escape (58).

Measured (whole-bundle printed output, before → after): react-navigation
example `= __hbc_iterBegin(` 399 → 235, `__hbc_iterNext(` 756 → 397, array
patterns 97 → 261; matched anchors 199 → 346.

## 8.4 Label names are per function (destr5-1130)

**Census** (react-navigation example, every one of the 58 label-escape
check refusals classified): all 58 were false positives of §6 item 5's
name match, none a real escape. Every function numbers its labels from
`L0`, and closures hermesc did not inline are emitted as nested `function`
declarations in the same statement list, so a nested function's own `L0:
{ ... break L0; }` matched the deleted run's `L0` by name. No sample was a
"skip the rest of the pattern" exit or a loop `continue`: structurally a
break outside the run cannot target a run label at all (the flanks are
reference-equal to `before`, where they sat outside the run's blocks).

**Fix.** `check` resolves every `break`/`continue` label in `after` the
way JS does (`freeLabelRefs`): to the nearest enclosing labeled statement
or labeled loop inside the same function; function, class and `iife`
bodies are separate label spaces and are not entered. Only a reference
left *free* in `after` that names a run label is an escape. That is still
a full check for what item 5 guards (a rewrite that left a reference to a
label it deleted), and it is the checker's own walker, sharing nothing with
the matcher. Fixture `524-destructure-label-reuse`.

Measured (whole-bundle printed output, before -> after): react-navigation
example `= __hbc_iterBegin(` 235 -> 145, `__hbc_iterNext(` 397 -> 209,
array patterns 261 -> 351; matched anchors 346 -> 397; check refusals
label-escape 58 -> 0 (one "unparseable: neither parses" remains).

## 8.5 Single-element patterns: the fused first step (destr6-1130)

**Census** (react-navigation example, refused anchors with samples): the
largest "other prefix shape" group was not a prefix problem at all. A
pattern with one element steps once, so hermesc keeps no next-method
register: `__t = __hbc_iterBegin(x); __t = __hbc_iterNext(__t[0], __t[1]);
v = __t[0]; rI = __t[1]` (every version, v84-v99). The prologue parser
expected the two begin tuple reads and refused.

**Fix.** The matcher views the fused step as the threaded form `rI =
__t[0]; FUSED_NEXT = __t[1]; __t = iterNext(rI, FUSED_NEXT)` (`rI` is the
step's own iterator read, so the extra early write is read only by the
step; `FUSED_NEXT` is no register, so no later step can thread it and the
site is necessarily single-element). `check` is unchanged and still
compares the raw run's effects -- begin, two tuple reads, step -- with the
canonical expansion, which has the same sequence. Fixture
`525-destructure-single-element`.

Measured (whole-bundle printed output, before -> after): react-navigation
example `= __hbc_iterBegin(` 145 -> 98, `__hbc_iterNext(` 209 -> 162, array
patterns 351 -> 398; matched anchors 397 -> 444. Remaining refused anchors
(~30) are mostly try-wrapped defaults (§8 Q1), closes inlined into an
enclosing block's tail, and `__pc`-tracked runs. rn-template's 3 begins are
for-of loops, not destructure sites.

## 8.6 Nested lists see the enclosing continuation (iifehole-1130, #37634)

Every "dead after the run" proof (the hole's stage register, `resolvePending`'s
hole-by-deadness, the state-escapes sets, and the checker's "a write the
replacement drops must not be read after the run") used to scan only
`list.slice(end)`. A nested list is not the rest of the frame: the body of an
emitter-reconstructed IIFE (spec 27) shares the enclosing function's registers,
and fn#7952 of the react-navigation example read the hole's dropped stage
register in the outer `return r3` after the `(function () { ... })();`. Both
sides now append `continuationAfter(fnBody, list)` (`src/passes/ast.ts`: the
siblings after each enclosing statement up to `fnBody`, a whole loop statement
for a loop body, the `finally` before leaving a `try`, later case bodies for a
`switch` case). The matcher additionally checks every register the run writes
and the replacement neither binds nor restores (`runWriteEscapes`), not only the
per-role sets, which missed a done-flag copy temp. hermesc does not inline an
IIFE whose body destructures (the iterator-close `try` blocks inlining), so the
regression is a hand-built tree (`destructure.test.ts`, "#37634": IIFE, `if`
arm, loop body). Audited for the same blind spot: `reg-split` (frame-wide
webs), `expr-rebuild` (`tryDA` treats the end of a list as not-dead, falling
back to whole-function use counts) and `array-literal` (in-run reads only) are
not affected.

## 8.7 Header-committed stage registers: a copy, not a refusal (destrreg-1130)

hermesc v96+ lowers `const [on, setOn] = f()` with a captured `on` by
staging each element in a register and committing it at the *next* unit's
head (`L1: { _e0_0 = r7; ... }`); code after the run may read the stage
register again (fixture 630's hooks-style `[r7, r6]` deps array). 3a531a80
correctly refused such patterns (dropping the run loses `r7`), which cost
the react-navigation example ~89 matched anchors. The matcher now keeps the
pattern and re-emits `r7 = _e0_0;` right after it when all of: `_e0_0` is a
non-register name this function declares; it is bound or written exactly
once anywhere in the function **including nested closures** (counted by a
dedicated walk, memoised per body: `identUses` folds a nested-closure write
into `nested`, which reads also bump, so it cannot prove this); that write
is the header `_e0_0 = r7` heading a unit block; the run writes `r7`
nowhere from that block on; and `r7` is not live into an exception handler.
Soundness: the slot is in this function's own environment, so every writer
is lexically inside `fnBody`; with one write, no iterator callback or later
code can change it, so at the run's end `_e0_0 === r7` on every normal exit,
and the copy only runs on normal exit (hence the handler condition). The
checker re-derives the site with the matcher, then re-verifies each copy
from `before` with its own write count and statement-order scan. Negatives:
`destructure.test.ts` "§8.7" (slot written twice at top level / in a nested
closure, undeclared slot, register live into a handler, tampered or dropped
copy). v84/v94 never needed the copy: they destructure into registers and
commit the slots after the close block.

Measured (`tools/passes/destructure-refusals.ts`, react-navigation example):
matched anchors 344 -> 390, printed `__hbc_iterBegin` 198 -> 152, array
patterns 297 -> 343 (before 3a531a80: 98 iterBegin, 397 patterns, so ~46 anchors
are still refused; the nested-closure write check changed none of them).
Classifying that remainder (the ~10 lost to #37634's `continuationAfter` /
`runWriteEscapes`, and the rest) is open.

## 8.8 Only an unconditional redefinition kills (#37732)

Every "dead after the run" proof (§8.6's list) used `defUse` and called a
register dead when no read came at or before its *first def in pre-order*.
That def may sit in an `if` arm: hermesc reuses a later element's register as
scratch on a throwing invariant path (the message concat) before the normal
path reads the element. react-navigation fn#11288 (HBC 98) printed
`[r16, arr3, , ,] = a1` and later read the dropped `r9`/`r13`. The matcher
and the checker's dropped-write rescan now share `liveOnEntry`
(`src/passes/ast.ts`): only a plain `rN = e;` kills, and only while control
is sure to reach it (before the first statement with a `break`/`continue`
leaving it); a `labeled` block's leading kills count after it, a nested
list's (if arm, loop, `try`, `switch`, `iife`) only for its own later reads.
The role-wise state-escapes sets moved from a strict `<` to the same rule
(a same-statement read-then-def is a read). Regression: construct
`632-destructure-conditional-reuse-reread` (v98/v99 bound all four elements,
was holes), `destructure.test.ts` "#37732" (the checker alone, with the
pre-fix matcher, abandons the site), `sweep-1130-destructure-cond-reuse`.

## 8.9 Defaults inside their abrupt-close try (destr-1213)

**Census.** Over the construct fixtures (decompiled, `= __hbc_iterBegin(`
left), array rest after an element was already recovered (§8.1); the
remaining refusals were per-element defaults (37, 39, 70 and every
HBC 98/99 function-body default), nested compound elements (37, 70) and
top-level sites. §8.5's react-navigation census names try-wrapped
defaults as the largest refused group, so defaults come first.

**Shape.** HBC 98+ (never v84-v96, whose defaults are the plain
direct-commit form of §2.2) lower each `x = init` element as `Lo: { Ld:
{ <step> } try { <init>; rS = v; [flag copies] break Lo; } catch (e) {
__exc = e; Lc: { rX = __exc; if (done) break Lc; [it copies]
__hbc_iterClose(it, true); break Lc; } throw rX; } }`. `<step>` is the
prologue (begin, step, `if (done) break Ld; rS = v; if (v !== u) break
Lo; break Ld;`) or a later element, staged-commit: `Ls: { [prev =
rS; rS = undefined;] if (prevDone) break Ls; step; if (done) break Ld;
rS = v; break Ls; } [copies] if (rS' !== u) break Lo; break Ld;`. The
handler is the JS protocol verbatim: a throw from the default closes the
iterator with a throw completion unless it is done, then rethrows.

**Rules.** The registers are proved by a small path walk over the unit
(`walkFlow`), not by name: a `break Ld`/`break Ls` guard must test a
register holding this element's done flag on every path to it; the
`!== u` guard a register holding the element's value (`undefined` when
the step was skipped); the handler's done test a register holding the
flag at every statement of the try body; the next element's guard a
register holding it at both exits of `Lo`. The try body is expression
statements only, ends `rS = init` plus flag copies, writes neither the
iterator nor the next method, and reads no register the run wrote except
targets already committed (`[a, b = a]`). A pc-tracked try is accepted
only as entry store `k` (every store in it `k`) plus a `[k, k]` guard.
The checker expands each default with the handler effects (guard throw,
`__exc` store, `__hbc_iterClose(_, true)`, rethrow), one per non-loop
try of the run, re-derived from the run. Refused, unchanged: two or more
defaults sharing one handler (hermesc merges them into one close block at
the function's tail: `twoDefaults`), a default plus rest (same merge;
both specced in §8.11),
nested compound elements and top-level sites. Fixture
`720-destructure-default-abrupt-close`; T2 in
`tests/gate/decompile/destr-1213-default-abrupt-close.test.ts`.

**Version note.** v84-v96 bytecode never closes the iterator when a
default throws; §8.10 keeps the recovery from adding that close.

## 8.10 Defaults without a close must not throw (destr2-1213)

**Problem.** A default lowered without an abrupt-close try (every v84-v96
default: hermesc emits none; HBC 98+ omit it only around defaults that
cannot throw) means a throw from the default leaves the iterator open:
the bytecode never calls `return()`. The recovered `[a, b = f(), c] = it`
does, by JS semantics, so the output gained a call the program never made.
The Hermes VM cannot see this (it recompiles the decompiled source with
the same quirk); Node can.

**Choice.** Semantics win over readability: the direct-commit default
paths (§2.2, prologue and later element) accept a default only when it
cannot throw: a literal, `undefined`, `this`, or a read of a decompiler
register (`rN`/`aN`: hoisted, never in TDZ). A call, a property get,
`new`, any operator and every other identifier (a global read can throw
ReferenceError, a captured `let` can be in TDZ) refuse, leaving the raw
iterator protocol. The §8.9 try-wrapped path is unaffected: there the
close is in the bytecode. Rejected: refusing only at v84-v96 by version
number; the rule keys on the shape (no close in the bytecode), which is
exactly the condition and needs no version plumbing.

**Cost.** Recovered array patterns with a default on the construct
fixtures (v84/v94/v96, before -> after), measured 2026-12-13 on every
construct fixture, excluding the new 840: 4 -> 2 at each version (the two
call defaults of `720-destructure-default-abrupt-close` fall back to the
raw iterator protocol; `39-destructuring-params` and `650-label-clean-late`
keep theirs). All array patterns: 43 -> 38 (v84/v94), 45 -> 40 (v96),
counting 840. HBC 98+ output is unchanged.

Fixture `840-destructure-default-throw-open`; T2 (decompiled under Node
and the VM vs the VM run of the same version's bytecode) in
`tests/gate/decompile/destr2-1213-default-throw-open.test.ts`.

## 8.11 Defaults sharing one close block (destrspec-1213; landed destrmerge-1213)

**Problem.** §8.9 refuses an array pattern whose abrupt-close tries share
one handler: two or more defaults (`[a = f(), b = g()] = x`, also with a
plain element between them or a later default reading an earlier target),
or a default plus a rest element (`[a = f(), ...r] = x`). At HBC 98+ every
such default still gets its own try, but hermesc emits ONE close block for
the whole pattern. This is the next-largest refused group after §8.9.

**Bytecode (v98 and v99 identical, from `twoDefaults` in fixture 720 and
fixtures 841-843).** Try `k` covers default `k`'s evaluation (or, for rest,
only the `PutByVal` append, as in §8.1). Every handler is `Catch rE` plus at
most one `Mov rF, rDk`, then it enters the shared tail, which is emitted
after the pattern's whole continuation (after the function's `Ret`, or at the
end of an enclosing try body: 843 `guarded`):

    Lh0: Catch rE ; Mov rF, rD0        <- one handler falls through
    Lt:  JmpTrue Lx, rF
         [Mov rI, rIt]                 <- iterator copy, sometimes (841 `three`)
         IteratorClose rI, 1
    Lx:  Throw rE
    Lhk: Catch rE ; [Mov rF, rDk] ; Jmp Lt   <- every other handler

`rE` and `rF` are one register for all handlers. The `Mov` is left out when
`rF` already holds element `k`'s done flag at every pc of try `k` (the
`twoDefaults` second default and the rest append, where `rF` holds the `===
undefined` result of the step it guards). Which handler falls through
depends on layout (the first in 720 and 842 `head`, the last in 841
`three`). Do not key on it.

**Structured form (what the matcher sees).** The pattern and its
continuation sit in an outer label `L0: { ... }`. Each try is the §8.9 one,
but its catch is `__exc = e; rE = __exc; [rF = rDk;] break L0;`. The rest
append's try (inside the §8.1 loop) has the same catch. After `L0` comes the
tail: `Lc: { if (rF) break Lc; [rI = it;] __hbc_iterClose(rI, true); break
Lc; } throw rE;`.

**Matcher.** Match the run as in §8.1/§8.9 up to each try. Then:

1. Collect the run's catches. Every one must be `__exc = e; rE = __exc;`
   plus at most one register copy `rF = rX`, ending `break L0`, with the
   same `rE`, `rF` and `L0` across all of them.
2. Find `L0`'s tail: the statements directly after the labelled block
   `L0` in its parent list. They must be exactly the close block above,
   testing `rF` and closing the threaded iterator (or a copy written in the
   tail from it), then `throw rE`.
3. Pair each try with its element by position. Try `k` is the try the
   matcher reached while consuming element `k`. Never pair by handler
   order or by the label of the `break`.
4. Done flag per handler (the soundness core). At each statement of try
   `k`, and on entry to its catch, the flag the tail tests must be the
   flag of element `k`'s own step: `rF` itself (no copy), or `rDk` (copy
   `rF = rDk`). Prove it with the §8.9 `walkFlow` path walk, not by
   register names. For the rest append, the flag is the loop step's
   `=== undefined` result (§8.1 R4).
5. Rewrite: the recovered pattern replaces the run inside `L0`. Delete the
   catches' `break L0`. Delete `L0`'s tail and unwrap `L0` only when no
   other `break L0` remains and the tail is unreachable without one. The
   continuation that ended in `L0` stays in place.

**Checker obligations (re-derived from the run).** (a) Expand each default
`k` with its own handler: guard throw if the pc guard is still printed, then
`__exc` store, then `if (!doneK) __hbc_iterClose(it, true)`, then rethrow
`rE`. `doneK` is element `k`'s flag, so a throw in default 2 after the
iterator finished at element 2 does not close it. (b) The rest append gets
the §8.1 expansion. (c) Each expanded close must be the one the shared tail
performs on that path. Concretely: on the edge from catch `k` into the tail,
the value of `rF` is `doneK`, and the tail's close argument is the threaded
iterator. (d) `L0`'s body never completes normally (it ends in
`return`/`throw`, or a `break` to a label outside `L0`). Otherwise the
normal path would fall into the tail, close and rethrow, and the rewrite
would drop that. (e) No statement outside the run's catches breaks `L0`.
(f) `rE`/`rF` are not read after the tail other than by the `throw` (they
are scratch). Acceptance test A2 checks the attribution by behaviour: every
`d(tag)` default is made to throw in turn against iterables done after 0-4
steps, and the decompiled program must print the same `next`/`return`
trace as the source.

**Refusals (stay raw).** Any catch that does more than the shape in step
1, or a tail that does more than close and rethrow. A tail shared with a
try that is not one of the run's elements (a user `try` around the pattern
whose catch also `break`s `L0`). Two patterns whose catches break the same
`L0`; until a fixture shows this, refuse instead of splitting. Nested
compound elements and top-level sites, as in §8.9. All of v84-v96: no tries,
and §8.10 applies. A pc-tracked try that is not entry store `k` plus a
`[k, k]` guard (§8.9). Parameter patterns go through `default-params` first;
if that rung leaves the prologue shape (§8 Q2), they are in scope only as
the ordinary `] = a1` assignment.

**As landed (destrmerge-1213).** The matcher does not special-case the
shared form. `inlineSharedTail` rewrites it into the §8.9 form first:
when `L0`'s body ends in `return`/`throw`/a break out of `L0` (d) and
every reference to `L0` is the last statement of a catch (e), the tail
runs only after those breaks, so inlining `Lc` + `throw rE` at each of
them, unwrapping `L0` and dropping the tail is an exact rewrite. The
ordinary matcher then runs on that list; the shared match is accepted
only if every inlined catch lies inside the matched run (a user catch
breaking `L0` refuses). The §8.9 handler (and the §8.1 rest handler)
accept one flag copy `rF = rDk` before the close test, where `rDk` is
proved by `walkFlow` to hold element `k`'s done flag at every statement of
try `k` (c). The checker re-derives the inlining with its own code (tail
shape, d, e), then runs the usual rescan, effect diff and liveness checks
on the inlined list; the deleted `L0`/`Lc` labels must not be referenced
in the output. Two relaxations the fixtures needed: a last default may
reuse the next-method register as scratch (`twoDefaults`; any later step
or rest then refuses), and a default may read the undefined sentinel as a
call's `this` (`Reflect.apply(f, u, ..)`) when every write of `u` in the
run is `u = undefined`; the writer then restores `u = undefined` before
the pattern. Still raw (A1b, `todo`): patterns inside a user `try`
(pc-tracked: 841 `throwsFirst`/`throwsSecond`, 842 `throwing`, 843
`guarded`, the §8.9 pc rule) and 843 `captured`, whose staged head copies
into a captured slot (`rS' = rS; _eN_k = rS'`), a §8.9 head shape not yet
accepted. Leftover `= __hbc_iterBegin(` over the construct fixtures:
41 -> 29 at v98 and at v99 (18 -> 16 fixtures), measured 2026-12-13 over every construct fixture.

**Fixtures and tests.** `841-destructure-defaults-shared-close` (two
defaults, a gap, three elements, a default reading earlier targets, a throw
in the first or second default), `842-destructure-default-rest-shared-close`
(default plus rest, at the head and after an element, two defaults plus
rest), `843-destructure-shared-close-declarations` (`let`/`const`
declarations, a parameter pattern, a captured target, a pattern inside a
user `try`/`finally`). Their throwing defaults run only where the close is
unobservable, so one `expected.txt` holds for every version. Tests are in
`tests/gate/decompile/destrspec-1213-shared-close.test.ts`. A1 checks that
every listed function is recovered at v98/v99 (A1b, `todo`, the
pc-tracked and captured-head ones). A2 is the throw-attribution differential above. A3 checks
that v84-v96 keep every call default raw (§8.10). A2 and A3 pass today on
the raw output and must keep passing.

## 8. Open questions

1. **The `try`-wrapped variants.** *Partly answered by §8.1 (array rest at
   function-body scope) and §8.9 (single-handler defaults); the cases listed
   in R6 and §8.9's refusals remain.* The rest-element loop and every top-level
   site sit inside `__pc` exception regions; v1 refuses them
   (`pc-tracked-region`). The sound extension is to match the region
   *including* its `__hbc_iterClose(it, true)` handler and check it against
   the canonical abrupt-close expansion — spec it as a follow-up rung
   revision after batch-4 `try-clean` lands, not as scope creep here.
2. **`default-params` at v99.** On `38`/`39` at v99, `default-params` did not
   fire (the `= {}` prologue block remains; `--emit-tree` shows no
   `default-params` in `passes=`), so this rung sees the parameter's
   destructure source still named by the prologue's register. The O-rule
   still matches (it keys on `rSrc`, not on where `rSrc` came from), but the
   printed result is uglier. Diagnose the v99 refusal (file the reason under
   its own `docs/BUGS.md` row if it is a default-params bug) before calling
   `39`'s output done.
3. **Member-expression targets** (`[o.a] = x`, `({ a: o.b } = y)`) — named
   *binding* targets are answered by §8.2; member targets are still
   observed in the fixtures; the `non-register-target` refusal records them.
   If the RN template bundle shows them, extend `pid` with a member form
   then, with the getter/setter ordering re-checked in `expand`.
4. **Swap-assignment readability.** `[first, second] = [second, first]` at
   top level is refused in v1 (it sits in a `__pc` region). When Q1 lands,
   the swap needs no special casing — it is a plain two-element pattern.
