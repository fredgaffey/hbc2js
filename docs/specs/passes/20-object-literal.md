# 20 — `object-literal` (stage B, catalogue row **28**)

Rebuild `r3 = {}; r3.remove = f; r3.x = 1;` back into `r3 = {remove: f, x: 1}`.

Evidence: `docs/lowering/object-literal.md` (v94 and v99 dumps of
`tests/fixtures/constructs/63-object-literal`). Fixture: `63-object-literal`.
See `docs/BUGS.md`'s 2026-09-01 "E2E tier 1 — buckets
diff:PutNewOwnById/PutById" row.

## 1. Purpose

The single largest readability bucket in the e2e diff triage: 153
rn-template functions and 248 react-navigation v98 carry a
`NewObject` + own-property-store run that the M4 baseline prints as a bare
`{}` followed by one assignment statement per property. The source was an
object literal; almost every module in a React Native bundle exports one,
and the values are usually **closures** (`literal-with-closure-values`), so
the baseline turns a 6-line `module.exports = { … }` into a 6-statement
paragraph with the register name repeated on every line.

Correctness is not at stake — the rung only changes *how* the same object is
built — so it earns its place by refusing anything it cannot prove
equivalent, and folding a **prefix** of a run when the rest is not
foldable rather than refusing the whole site.

## 2. Baseline shapes (measured, v94 and v99)

Both dumps are in `docs/lowering/object-literal.md`. In one line each:

* **v94**: `NewObject rD` then, with every value already computed into a
  register, one `PutNewOwnByIdShort`/`PutNewOwnById`/`PutOwnByIndex` per
  property, contiguous.
* **v99 (Static Hermes)**: `NewObjectWithBuffer rD, shape, values` — the key
  list is pre-declared in the shape table and the emitter already prints it
  as a populated literal with placeholder values — then
  `PutOwnBySlotIdx`/`DefineOwnByIndex`/`DefineOwnById` per non-constant
  property. Values are computed *between* the stores as often as not.

`src/emit/shapes.ts` resolves a slot index back to its key name, and
`src/emit/lower.ts` lowers every one of these to the same JS AST node —
`assign(member(rD, key), value)` — as `PutById` does. §4 precondition 4 is
the rule that tells them apart again.

## 3. AST the rung owns

None. It writes `k:"object"` nodes (`src/emit/ast.ts`'s `ObjectProp`), which
already exist for `NewObjectWithBuffer`. No framework AST change.

Framework prerequisite (`src/passes/ast.ts`): `originOf(stmt)` and
`opcodeAt(cfg, offset)` — the emitter's `Origin` stamp plus a memoised
offset→opcode index over `ctx.cfg`. Both are framework, not pass, code
(D12a: a pass may not import `src/emit` or `src/cfg`).

## 4. Matcher — preconditions

`match(list, ctx)` scans the statement list for the first index `i` at which
**all** of these hold. Every one of them is a refusal rule; failing one
either skips the definition entirely (1, 2) or ends the run at that
statement so that only the prefix folds (3–7).

1. **Fresh, ordinary object.** `list[i]` is
   `rN = <object literal whose every property value is a literal>` with `rN`
   a register name (`isRegisterName`), and its origin opcode is one of
   `NewObject`, `NewObjectWithBuffer`, `NewObjectWithBufferLong`.
   `NewObjectWithParent`/`NewObjectWithBufferAndParent` are refused: their
   prototype is a runtime value the rebuilt literal would silently drop. A
   property value that is *not* a literal means the list has already been
   rewritten once — this is also the rung's PL-08 fixed point.
2. **Straight-line, contiguous run.** The folded stores are exactly
   `list[i+1] … list[i+n]`, with nothing in between. `match` is called per
   statement list, so an `if`/loop/`try` body is a different list and a
   control-flow boundary can never be crossed. Contiguity is what makes the
   rewrite trivially effect-preserving: the only statement a folded value
   expression moves across is the definition itself, and creating an object
   is unobservable, so no two effects change order. The first non-store
   statement ends the run.
3. **A store into that register, with a statically known key.** `list[j]` is
   `rN.key = v` (non-computed, `key` a safe identifier) or `rN[k] = v` with
   `k` a canonical integer index or a quoted string literal. Anything else
   (a computed key that is an expression, a `rN[rM] = v`) ends the run.
4. **The store opcode is an own-property define.** Read from the statement's
   origin: `PutNewOwnById`/`…Long`/`…Short`, `DefineOwnById`/`…Long`,
   `PutOwnByIndex`/`…L`, `DefineOwnByIndex`/`…L`,
   `PutOwnBySlotIdx`/`…Long`. **`PutById`/`PutByIdLoose`/`PutByIdStrict`/
   `TryPutById`/`PutByVal…` end the run**: they are a full `[[Set]]`, which
   walks the prototype chain, so `o = {}; o.a = v` is *not* `o = {a: v}`
   when `Object.prototype` carries an accessor or a non-writable `a`. See
   `docs/lowering/object-literal.md`'s opcode table and DECISIONS D24.
   A statement with no origin (one a previous rung synthesised) also ends
   the run — the rung never guesses.
5. **The key is not `__proto__`.** In a non-computed literal key position
   `__proto__: v` sets the prototype instead of defining a property.
   Refused in both spellings (`__proto__` and `["__proto__"]`) so that one
   rule covers both.
6. **The value does not observe the half-built object.** `identUses` of
   `rN` over the store's value expression must be zero reads and zero
   writes: `r3.b = r3.a + 1` reads the partially-built object and is not a
   literal; `r3.a = f(r3)` escapes it. (The half-built object cannot be
   observed any *other* way: `rN` is a Hermes register, nothing else can
   name it, and until a store leaks it the object is unreachable.)
7. **Accessors and non-enumerable defines are not `assign` nodes at all.**
   The emitter renders `PutOwnGetterSetterByVal` and `PutNewOwnNEById` as
   `Object.defineProperty(rN, …)` calls, which fail precondition 3 *and*
   read `rN`, so a getter in the middle of a literal ends the run there and
   the properties before it still fold. Fixture case E is exactly this.

At least one store must fold (`n >= 1`), otherwise `match` moves on — which
is also what makes the rung idempotent.

**Duplicate keys.** If a store's key is already in the accumulated property
list (the v99 `NewObjectWithBuffer` placeholder case) its value is replaced
**in place**, keeping the original position. That is precisely what
`{k: <lit>, …, k: v}` means and what re-defining an existing own data
property does: the property keeps its insertion position and takes the new
value. Nothing observable is lost by not evaluating the placeholder, because
precondition 1 has already established it is a literal.

## 5. Writer

`list[0…i-1]` ++ `[{...list[i], expr: rN = {props}}]` ++ `list[i+1+n…]`.

The definition statement is spread rather than rebuilt so the `NewObject`
instruction's `origin` stamp survives onto the rebuilt literal — it really
is the statement that instruction produced. Integer keys are written
non-computed (`{0: v}`, not `{[0]: v}`); a key that needed quoting stays
computed (`{["a b"]: v}`), matching `src/emit/literals.ts`'s own rendering
of a buffer literal.

## 6. Checker

Recompute-and-diff, the `optional-chain`/`spread-rest` pattern: `check`
re-runs the real matcher on `before` and never looks at the driver's
captured match data. It then asserts

1. `after.length === before.length - storeCount`;
2. every statement before the definition, and every statement after the run,
   is **reference-identical** to its `before` counterpart (so the rung
   cannot have touched anything outside the run);
3. `after[defIndex]` is `rN = <object>` for the recomputed `rN`;
4. the written property list is, element for element, the recomputed one:
   same length, same key, same `computed` flag, same order, and each value
   structurally equal to the store's own value expression — which is how a
   dropped, duplicated or reordered property is caught;
5. no written property value mentions `rN` anywhere (precondition 6
   restated on the *output*, with a deliberately over-eager syntactic search
   that also looks inside nested closures);
6. `parses(after)`.

## 7. Ordering, refusals, fixtures, metrics

**Ordering.** `after: ["expr-rebuild", "global-access", "call-shape"]`,
`before: ["jsx-recover", "var-naming"]`; registered between
`optional-chain` and `jsx-recover`, i.e. last but one in D23's
structure-recovery block.

* *After `expr-rebuild`*: a store's value is a bare register until
  `expr-rebuild` has inlined the expression that produced it. Before it,
  every literal would come out as `{x: r3, y: r2}` — no worse, but no better
  than the baseline either.
* *After `global-access` and `call-shape`*: a method value that is still a
  `Reflect.apply` survivor or a `globalThis.x` chain is not worth hoisting
  into a literal, and both rungs rewrite exactly the expressions this rung
  then freezes into property positions.
* *Before `jsx-recover`*: `jsx-recover` keys on the **props object** of an
  element-creation call. A props object built by `NewObject` + stores is not
  an `object` node until this rung has made it one, so running after
  `jsx-recover` would leave every such element unrecovered.
* *Before `var-naming`* (and therefore before `fn-naming`/`reg-split`): D23
  — this is a structure-recovery rung, it deletes statements and it reads
  the bytecode origin of the statements it deletes, so it must run while
  every register still carries its original bytecode identity.

**Resolved, under a condition** (docs/BUGS.md `object-literal-putbyid`,
`object-literal-interleaved`, `object-literal-computed-key`):

* **`PutById`/`PutByIdLoose`/`PutByIdStrict`/`TryPutById`** — *superseded
  2026-11-10 by docs/DECISIONS.md D27a.* The 2026-09-05 resolution folded
  such a store on a fresh object while nothing in the run had an effect; that
  is unsound against an accessor or non-writable property put on
  `Object.prototype` by code that ran *before* the object existed (construct
  fixture `390-putbyid-fold-inherited-setter`). A `PutById`-family store into
  a key the object does not own yet now ends the run, as §4 precondition 4
  originally said. One case still folds: a `PutById` into a key the literal
  already owns as a plain data property (a v84–v96 `NewObjectWithBuffer`
  placeholder fill, or an earlier fold) — a value update of an own writable
  data property, no prototype walk (the §9.1 kind C argument). A literal with
  no prototype chain (`__proto__: null`) would also be sound; the rung does
  not build those.
  Measured 2026-11-10 (passes-on, strong normalisation): react-navigation v98
  8177 -> 8186 IDENTICAL of 14437 (`diff:NewObject/NewObjectWithBuffer`
  10 -> 0: the old fold made hermesc recompile `{}` + stores as a buffer
  literal); rn-template v94 2101 -> 2101, decompiled output byte-identical.
  Readability cost: 24 literals in 19 react-navigation modules now print as
  `{}`/a shorter literal followed by `o.k = v;` statements.
* **An interleaved statement inside the run** (v98/v99 `NewObjectWithBuffer`
  computing a value *between* two stores, `63-object-literal` fn `table`) no
  longer ends the run outright: a **pure register def** (`rX = <expr>` with
  no call/member access — `isPure`) commutes above the whole run when
  `canHoist`'s three-part check proves it safe (no earlier fold already read
  `rX`; nothing `rX`'s value reads was written by the run so far; `rX` is
  not the object's own register) — see `match.ts`'s `canHoist` doc comment
  for the exact rule and its unit tests for both directions. **Residual**: a
  register *reused* for a self-referential redefinition (`r2 = r3 + r2`,
  `table`'s `len` property at v98/v99) correctly still refuses — hoisting it
  would change what an earlier fold in the same run read from that same
  register — so `table` folds 3 of its 4 properties into the literal at
  v98/v99 (`len` stays a trailing store) and 2 of 4 at v84/v96 (a different,
  unrelated register-reuse shape for the `10` key); only v94's register
  allocation happens to give every value its own register, folding all 4.
  This is a real, permanent limit of the sound local commutation rule, not
  an unimplemented case — folding it would require reasoning about which
  *generation* of a reused register a later statement reads, which this
  rung does not attempt.

* **`PutOwnByVal`/`DefineOwnByVal` (a computed key)** (docs/BUGS.md
  `object-literal-computed-key`) now folds too — unlike `PutNewOwnById`/
  `PutById`, this opcode is only ever emitted for an object-literal
  *syntax* property (`{[k]: v, ...}`); a later, separate `o[k] = v`
  assignment statement compiles to a full-`[[Set]]` `PutByVal` this rung
  does not touch, so there is no `object-literal-putbyid`-style
  prototype-chain question here at all. `storeOf` already handles the case
  where `expr-rebuild` inlined the key down to a literal (a compile-time
  constant, treated exactly like any other own-define). For a key that is
  still a genuinely dynamic expression — a register, a free-variable read,
  a `member` chain ("member-of-const"), or a richer expression (a call, …)
  that `expr-rebuild` already proved safe to inline at exactly that
  position via its own R1a/R1b adjacency rule (`docs/specs/passes/
  02-expr-rebuild.md`) — a new `computedStoreOf` recognises the store and
  folds key and value together once each passes the same "does not read or
  write the object's own register" check every other store's value
  already gets (`match.ts`'s `computedStoreOf` doc comment); the key
  expression is kept as `ObjectProp.keyExpr` (printed, and visited by every
  shared walk -- bench 2026-11-24: a register hidden in the string key was
  renamed at its def by var-naming but not in `{[r12]: v}`, a runtime
  ReferenceError) and also
  rendered into `ObjectProp.key`'s string field at ASSIGNMENT precedence by
  a new `renderComputedKey` (`src/passes/ast.ts`, the same D12a
  `print.ts`-re-export gap `printProgram` already uses — `ClassMember.key`'s
  `classMemberKey` renderer is the precedent, same bound). **Duplicate-key
  aliasing**: a computed key's runtime value can coincide with an
  already-declared literal key, and this rung cannot prove it does not. A
  *later* plain-key store's own fold (`props[at] = …`) keeps that entry's
  *printed position* — correct when the two entries are provably the same
  literal spelling, but if a **computed** key sits between them and might
  alias that same runtime key, printing the later plain store's replace
  ahead of the computed entry (in the run's *textual* position, though it
  ran chronologically *after* it) would let the wrong write win: `{a:
  <placeholder>}` then `o[k]=5` then `o.a=10`, if `k==="a"`, must end at
  `a: 10` (the last chronological write) — folding all three naively as
  `{a: 10, [k]: 5}` evaluates `k` *after* `a`'s replace and ends at `a: 5`
  instead. So a computed key may fold only while it is the run's last
  fold, or every fold after it is also computed — a fresh `props.push` for
  a *new* key, computed or not, never has this problem (it always
  preserves program order relative to every earlier entry; only the
  *replace-in-place* shortcut can jump a later chronological write ahead
  of an unproven-non-aliasing computed one). `match.ts`'s `sawComputedKey`
  flag enforces exactly this: once true, no further literal-key fold is
  attempted in the run — a prefix-fold, same as every other refusal here.
* **Define, not `[[Set]]`, for a key that is not provably plain**
  (adversarial-1110, constructs/770). `src/emit/lower.ts` prints an
  enumerable `PutOwnByVal`/`DefineOwnByVal` as `o[k] = v` only when the key
  register statically holds a number or a string other than `"__proto__"`
  AND the object register is a fresh `NewObject`/`NewObjectWithBuffer`;
  otherwise (a dynamic key, which may be `"__proto__"` at runtime, or a
  `NewObjectWithParent` object whose parent may have a setter for it) it
  prints `Object.defineProperty(o, k, {value: v, writable: true,
  enumerable: true, configurable: true})`. `computedStoreOf` folds that
  exact all-true descriptor shape into `{[k]: v}` like a computed
  assignment, and the emitter's `Object.defineProperty` callee counts as
  no read for expr-rebuild (`firstReadOrder`/`effectSequence`, like
  `Reflect.apply`), so a call key still inlines. Only a define whose object
  is not a literal being built (a `__proto__:`-parented `Object.create`,
  or a fold refused above) stays a `defineProperty` call.

**Refusals left open** (each a prefix-fold, never a wrong rewrite):

| Shape | Why refused | Ledger |
|---|---|---|
| a `PutById`-family store into a key the object does not own yet (D27a) | a full `[[Set]]`: an inherited setter or non-writable property installed before the object existed would observe it | docs/DECISIONS.md D27a; fixture `390-putbyid-fold-inherited-setter` |
| an interleaved statement that is not a *pure register def*, or one `canHoist` refuses (reads the object being built, or redefines a register an earlier fold already read) | commuting it above the run is not proven safe | `docs/BUGS.md` `object-literal-interleaved` |
| an interleaved pure register def whose register is live into an enclosing catch/finally, when a folded value or computed key before it can throw (`hoistCrossesLiveThrow`) | the hoist moves the store above the throw; the handler would read the later value | fixture `1010-literal-hoist-past-throwing-element` (hunt2-1214) |
| a computed-key store whose key or value reads/writes the object's own register | precondition 6, same as every other store | `docs/BUGS.md` `object-literal-computed-key` |
| a plain-key store that follows an already-folded computed-key store in the same run | the computed key might alias it at runtime; folding both risks the wrong write winning (see above) | same row |
| accessor properties (`get`/`set`) | no literal AST for them; run ends there, prefix folds | same row |

**Fixtures.** `63-object-literal`: A plain data literal, B literal with
closure values, C integer keys, D negative (intervening read), E negative
(accessor mid-literal), F negative (the object escapes mid-run).
`77-object-literal-computed`: G computed key from a parameter, H computed
key from a call result, I a plain key folding together with a following
computed one, J negative (a plain key after a computed one — the aliasing
hazard). All five HBC versions.

**Metrics.** rn-template `diff:PutNewOwnById/PutById`
bucket counts, before/after — reported in the landing report.

*(There is no section 8: it was never written, and the numbering is kept so that the `section 9`/`section 10` anchors cited from code comments and other docs stay valid.)*

## 9. Amendment 2026-11-09 — `object-literal-arg` (round-trip bucket `diff:GetById/NewObjectWithBuffer`)

**Problem.** The re-export header `Object.defineProperty(exports, "x",
{enumerable: true, get: function () {...}})` (the largest-but-one DIFFERENT
bucket on react-navigation, 702 functions) decompiled to `r7 = Object; obj =
{enumerable: true, get: _fn2}; r7.defineProperty(r6, "x", obj)`: the
emitter's method-call fusion (spec 07 §7.4) re-emits the `defineProperty`
read at the call, and `object-literal` folds the descriptor in its own
statement after `expr-rebuild` has already run, so nothing put the literal
back in its argument slot. The recompile allocates the descriptor before
reading `defineProperty`; hermesc reads it first.

**Choice.** A separate rung, `src/passes/object-literal-arg`, registered after
`jsx-recover` (it, `class-recover` and `private-fields` read a props or
descriptor object out of its own `rN = {...}` statement) and before every
renaming rung. Two site kinds, both inside one straight-line list:

* **A — literal into argument.** `rO = <inert literal>` (fresh-object origin
  opcode), immediately followed by a call statement with `rO` as one direct
  argument; `rO` single-use (expr-rebuild D-b) or overwritten before any
  further mention (D-a). *Inert*: every value is a literal, `this`, a register,
  the name of a never-reassigned function declaration of this function, or a
  nested inert array/object; no spread, computed or `__proto__` key. Moving
  such an allocation later is unobservable: it runs no user code and cannot
  throw; nothing evaluated before the slot can reach the object (its one
  reference is the slot); and its inputs cannot change in between, because a
  register is frame-local (no getter can write it) and the callee/earlier
  arguments are checked to assign none of the literal's inputs. A global
  identifier value (`{value: g}`) or a property read (`{value: src.v}`) is
  *not* inert — a getter can observe the order — and refuses `not-inert`
  (fixture `141-define-property-observable-literal`).
* **B — callee base.** `rC = E` with `E` a global identifier or a
  non-computed member chain over one (it reads no register), then only
  statements that cannot observe or be observed by `E`'s getters (no value,
  or `rX = <literal or register>`; review-1110 objlit/fold: `isPureStmt` let a
  global getter read or a `valueOf`-calling `+` run before `E`, fixture 330)
  that never mention `rC`, then a call whose callee is
  `rC.m`, `rC` dead after it. The callee's base is the first thing the call
  evaluates, so `E` runs at the same point of the effect sequence; this is
  expr-rebuild's R1a, which could not fire while kind A's literal still stood
  between the two.

Result on fixture `140-define-property-getter`: `Object.defineProperty(a1,
r5, {enumerable: true, get: get})`, round-trip IDENTICAL at v94/v96/v98/v99
(v84 differs earlier on an unrelated TDZ `ThrowIfEmpty`).

**Measured** (react-navigation v98, passes-on, strong normalisation): on its
own 6590 -> 6883 IDENTICAL (bucket 702 -> 219, no function lost IDENTICAL; the
other 190 moved on to later first-differences, mainly
`PutOwnBySlotIdx/PutByIdStrict` +60, `TryGetById(reg)` +31,
`CreateDerivedClass`/`CreateBaseClass(imm)` +46). Merged with call-shape R3e:
6645 -> 6938 IDENTICAL (48.06%).

**Rejected.** Re-running `expr-rebuild` a second time after `object-literal`:
it would inline every adjacent impure definition everywhere (R1a allows an
impure value into the next statement), not just these, with no inertness
proof for the literal's move across the callee read.

**Found on the way, not fixed here.** The fusion itself moves the method read
past intervening statements that *can* observe it (`api.m(t, "c", {value:
src.v})` logs `v,m` after decompilation, `m,v` originally) — docs/BUGS.md
2026-11-09 "method read moved past an intervening getter", reproducer
`tests/fixtures/adversarial/49-method-read-before-getter-arg` (a `todo` test in
`tests/gate/passes/object-literal-arg.test.ts`).

### 9.1 Amendment 2026-11-10 — kinds C and D (round-trip buckets `diff:NewObjectWithBuffer/CreateClosure`, `diff:PutOwnBySlotIdx/PutById*`)

**Problem.** In a value-context branch — `Object.defineProperty(t, k, d.get ?
d : {enumerable: true, get: function () {...}})`, the `export *` loop Babel
emits, and Metro's asset factories `registerAsset({..., scales: [1], ...})`
— the literal decompiles as a sequence `(rN = {..., get: null}, rN.get =
_fnN, rN)`: hermesc v97+ builds a non-constant key as a NewObjectWithBuffer
placeholder plus `PutOwnBySlotIdx`, and the emitter prints that fill as an
assignment (recompiles to `PutById*`). `object-literal` cannot fold it: it
works on statement lists, and a sequence element has no bytecode origin.
Separately, the getter stays a hoisted declaration, whose closure hermesc
creates *before* the literal in that branch (inline: after).

**Choice.** Two more kinds in `object-literal-arg`. **C (slot fill):**
inside a sequence, `rN = {inert literal}` immediately followed by `rN.k = v`
(`v` inert, `k` a plain data key the literal already owns exactly once)
becomes `rN = {..., k: v, ...}`; then a trailing `(..., rN = L, rN)` with
`rN` dead afterwards (D-b, or D-a local to the list) becomes `(..., L)`. Sound
for *any* store opcode: `[[Set]]` on an own writable data property of an
ordinary object is a plain value update (OrdinarySetWithOwnDescriptor) — no
prototype walk, no setter, position kept — and the adjacent fresh literal
(no accessor/spread/computed/`__proto__` key) cannot have changed in
between. A store to a key the literal does *not* own is refused (that one
does walk the prototype chain; fixture `261-literal-slot-fill-observable-store`
covers an accessor key). Before v97 there are no placeholders, so kind C
does not fire there. The fill value may also be a function expression
`function _fnN() {...}` (added in land2-1213 for clospos-1213, which was
reverted the same day, d7606eb7; the emitter now prints a closure at its site
only when it is created more than once per activation, spec 27 section 12).
After the revert no fixture is known to exercise this branch (it is in
`src/passes/object-literal-arg/match.ts`); whether to keep it is an open
decision. Closure creation is inert, and when N's bytecode name is the key and the body
never names `_fnN`, it fills the slot as `k: function () {...}`; its body
must hold no sequence or nested function the fold could reach into. Fixture
`260-literal-slot-fill-in-sequence` v98/v99 folds through kind D again. **D (closure slot):** a top-level `function _fnN` whose
only mention in the whole function (own body included) is a literal's `k:`
value, with bytecode name `k`, inside a `seq`/`cond`/`logical` of a
top-level statement, moves into the slot as `k: function () {...}`.
Closure creation is unobservable, nothing else can name it, it captures the
same function scope (top-level list, no block in between), and an anonymous
function as property `k`'s value is named `k`. Straight-line literals keep
the declaration form (they round-trip either way).

**Rejected.** Teaching the emitter to print `PutOwnBySlotIdx` into the
literal while building the sequence: it would duplicate `object-literal`'s
fold inside `src/emit` and, with passes off, change output nobody asked to
change.

**Measured** (fixture `260-literal-slot-fill-in-sequence`): both functions
round-trip IDENTICAL at v98/v99. React-navigation v98 passes-on, strong
normalisation: 7695 -> 8177 IDENTICAL of 14437 (53.30% -> 56.64%), no
function lost IDENTICAL; `diff:NewObjectWithBuffer/CreateClosure` 312 -> 7,
`diff:PutOwnBySlotIdx/PutByIdLoose` 172 -> 2 (`.../PutByIdStrict` 257 -> 248
is a different shape, untouched).

**Found on the way, fixed separately.** `object-literal`'s `PutById` fold was
unsound against an inherited setter installed *before* the object existed —
docs/BUGS.md 2026-11-10; the fold is gone (docs/DECISIONS.md D27a), the
reproducer is construct fixture `390-putbyid-fold-inherited-setter`.
