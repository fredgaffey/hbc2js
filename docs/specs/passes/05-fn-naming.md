# 05 — `fn-naming` (stage B, catalogue row **R4**)

Reading list: `src/passes/README.md`, this file. Depends
on `01-framework-fixes.md` (`ctx.module`, `ctx.fnBody`, `src/passes/ast.ts`);
runs after `expr-rebuild` and `global-access`.

## 1. Purpose

The emitter names every function-table entry `_fnN` and puts the real name in a
provenance comment, because the bytecode name is untrusted input and may
collide, shadow, or not be an identifier at all. When it *is* a safe, unused
identifier, use it. Pure alpha-renaming: no statement moves, no expression
changes shape.

Before — `19-var-hoisting/v94.hbc`, `fn#0 "global"`:

```js
function _fn1() {
  // fn#1 "demo"
  …
}
r2 = _fn1;
r0.demo = r2;
```

After (`expr-rebuild` has already folded `r2`):

```js
function demo() {
  // fn#1 "demo"
  …
}
globalThis.demo = demo;
```

## 2. Baseline shape

`src/emit/function.ts` emits each child as `{k:"func", name:"_fnN", params,
body:[{k:"comment", text:`fn#N "name"`}, …]}`, hoisted into the *parent*
function's body list, and every reference as `{k:"ident", name:"_fnN"}`
(`fnName(n)` in `src/emit/names.ts`). Inline children (`loopLocalEnvSlots`
path) appear as `func` **expressions** with `name: null`. `_fn0`, the global
function, is additionally referenced by `emitModule` outside any function
(`_fn0.call(globalThis)`).

## 3. AST shape the rung owns

May match/rewrite: the `name` of a `k:"func"` statement, `func.params` (not in
this rung), and every `{k:"ident", name:"_fnN"}` in the same function body.
**Must not touch** anything else — this is alpha-renaming and nothing more.
The `// fn#N "name"` comment stays exactly as it is: it remains the provenance
link back to the function table.

## 4. Matcher

**The site is the function-body root list only**: `match` returns `null` unless
`node === ctx.fnBody`. `_fnN` is declared by a `func` statement in that list and
its scope is the whole body, so a per-sublist site could not see every use.

Walk the root list for `func` statements named `/^_fn(\d+)$/`. For **every** one
that qualifies, capture `{ index: N, from: "_fnN", to: name }`; the match's data
is the whole batch, in statement order (`renames`), and `at.offset` is the
first one's statement index. **Batched, not one per match** (P-1, 2026-08-31):
the verdicts are independent of each other — a rename only ever introduces a
`to` that no other candidate could have claimed (two candidates wanting the
same `raw` are both `duplicate-name`, condition 6), so renaming one per driver
iteration produced exactly the same output at O(K²·B) cost (K candidates
re-classified, each with whole-body walks, after every one of K splices; a
React Native bundle's global function has K≈440 over a multi-megabyte body —
hours). The batched match computes conditions 4–5's body-wide sets once per
classification (the scope index is built once, lazily), O(B).
Qualification —
all required:

1. `!ctx.module.isGlobalFunction(N)` (never rename `_fn0`; `emitModule`
   references it from outside every function body).
2. `raw = ctx.module.functionName(N)` is non-empty and `isSafeIdentifier(raw)`
   (valid `[A-Za-z_$][A-Za-z0-9_$]*`, not a reserved word — `src/passes/ast.ts`,
   copied from the emitter's rule; rungs may not import `src/emit/names.ts`).
3. `raw` does not match `/^(_fn\d+|_e\d+_\d+|r\d+|__.*|_exc\d+|L\d+|__state\d+)$/` —
   it must not be able to collide with an emitter-generated name class.
4. `raw ∉ freeNames(ctx.fnBody)` — no free reference to that name anywhere in
   this function or any function nested in it (this is what stops a rename from
   capturing a global that `global-access` just exposed, e.g. a function named
   `print`).
5. `raw` is not already declared in `ctx.fnBody`: not another `func` statement's
   name, not a `decl`/`init` name, not a parameter of this function, not an env
   slot name the function declares.
6. No *other* `_fnM` (M ≠ N) in this list would claim the same `raw`. Two
   entries with the same bytecode name → refuse both (`duplicate-name`); do not
   invent `name_2` suffixes, they read worse than `_fnN`.

**Function expressions (fix-closure-identity-2).** Spec 27 section 12 emits a
closure created more than once per activation as a named function
*expression* `function _fnN() {...}` at each creation site, at any depth of
the body. Each distinct `N` found as an expression name (and not also a root
`func` statement) is a candidate too, classified by conditions 1-6 exactly
as a declaration is; every site carrying `_fnN` is renamed alike. The name
binds only inside the expression, and conditions 4-5 are computed over the
whole `ctx.fnBody`, which contains it, so no reference in the body can be
captured.
The checker pairs function-expression names of `before`/`after` in walk
order (the rename changes no structure) and treats each `(from, to)` pair
once.

**Conditions 4-5 are scope-exact (fix-closure-identity-2, refused names).**
Read literally over the whole body, they refused a name declared in *any*
nested scope: a generator's or async function's outer function (its inner
body function carries the same name), a function whose name a sibling uses
for a local or a parameter. Each such function kept `.name` `_fnN` at run
time. `renameHygiene` (`match.ts`) instead indexes the body's function scopes
(the root, every `func`, every `iife`) in one walk and refuses only a real
capture: `to` declared anywhere in the binding scope (the root for a
declaration, the expression for a section-12 expression); an occurrence of
`to` under the binding scope that no whole-scope binding strictly inside it
resolves (parameters, an expression's own name, top-level
`decl`/`init`/`func`/`classdecl`; parameters only when one has a default);
or an occurrence of `from` with a scope declaring `to` anywhere (blocks,
`catch`, `for-in` included) between it and its binder. The checker re-runs
the same function, counts `to`'s after-references as the renamed ones plus
those it already had, and states obligation 3 forwards (`after` prints as
`before` renamed `from -> to`), since `to -> from` is no longer injective.
Measured over the construct fixtures at v99: 104 distinct `already-declared`
refusals before, 0 after. Still refused, correctly: a name the body reads
as a free global (`{ probe: function () { return probe; } }`), and the
unsafe names of accessors (`get x`, printed as accessors already) and of
generator inner functions (`?anon_0_*`).

**4a. Name-only rewrite (fix-closure-identity-2, `captures-free-name`).**
*Problem:* a function whose bytecode name the body reads as another binding
(`{ JSON: function (v) { return JSON.stringify(v); } }`, a global `probe`)
cannot be alpha-renamed, so it keeps `.name` `_fnN`. *Choice:* give it the
name without a binding, through ES NamedEvaluation of an object-literal
property: an expression `function _fnN(p) {...}` becomes
`{raw: function (p) {...}}.raw`; a root declaration becomes
`var _fnN = {raw: function (p) {...}}.raw;`, keeping its `_fnN` binding and
moved to the end of the root list's leading run of `func`/`comment`/
`directive` statements, so it is initialised before anything that could read
it (the declaration was hoisted). SetFunctionName defines `.name` with the
attributes Hermes gives every function name (non-writable, non-enumerable,
configurable) and needs no global. Refused: an expression that refers to its
own `_fnN` (its only binding is removed), the key `__proto__` (a
`__proto__: v` literal sets the prototype), the `_fnN` emitter name class, a
Hermes internal name (`?anon_0_...`); a reserved word is a valid key and is
allowed. **huntm-1214 (fixture 1260):** the class also takes the
`reserved-word` and `unsafe-identifier` refusals of the alpha-rename (a
function keyed `class`, `yield`, `let`, `a-b`, `01`, `5`, `x y`, a lone
surrogate kept `.name` `_fnN`); a name that is not an ASCII IdentifierName is
printed as a quoted key, `{"a-b": function () {...}}["a-b"]` (pure-ASCII
escapes, `\uNNNN` for lone surrogates), which NamedEvaluation turns into the
exact `.name`. **hunto-1214 (fixture 1261):** it also takes the
`emitter-name-class` refusal (`r0`, `r3_1`, `L2`, `_e1_0`, `_exc0`,
`__state0`, `__x`, `__proto__x`), always as a quoted key
(`{"r0": function () {...}}["r0"]`), so the name prints only inside a string
literal, which every printed-text scanner (split `TRACE_STMT_RE`,
`ENV_SLOT_ORIGIN_RE`, native-manifest, readability binding hints) already
meets as ordinary user string content and none reads as a register, label
or env slot. `_fnN` stays refused: `src/split/index.ts` `scanFnIdentifiers`
skips comments but not string literals, so a quoted `"_fn5"` would pull
function 5 into the module file. It does match whole tokens only
(huntp-1214): a name that merely contains `_fnN` (a function renamed
`my_fn3`, a property `o.get_fn12`) is not a reference, so such a recovered
name pulls nothing (`tests/gate/split/fn-ident-boundary.test.ts`). **fix1090-1214 (fixtures 1090-1094): the empty name.** Hermes records `""`
for a function in a position without NamedEvaluation (an assignment to a
member, a call argument, an array element, a comma operand, a callback); the
hoisted `function _fnN` gave it `.name` `"_fnN"`. Every anonymous candidate
(condition 2 fails only on `""`) now takes this class with `raw` `""`,
printed as the comma form `(0, function () {...})` (a declaration becomes
`var _fnN = (0, function () {...});`): a comma expression is never an
anonymous function definition, so no context names it, and it reads better
than an empty key (`{ "": f }[""]`). Where no context could name it anyway
(a call or `new` argument, a call's callee, an array element, the value of a
member assignment, a `return`), `collapseAnonWrappers` (`src/passes/ast.ts`)
prints the bare `function () {...}`; it is applied by this class's writer and
by closure-inline to the values it places. The checker wraps the empty-name
expression sites of `before` forwards (several share the raw `""`, so they
cannot be undone by name) and compares both sides with the collapse applied;
a bare function under an identifier assignment is refused. A Hermes-internal
name (`?anon_0_...`) and a self-referencing expression stay `_fnN`;
`--passes=none` keeps `_fnN` (raw tier). The
checker (`nameOnlyCheck`, `name-only.ts`) re-derives every refusal on
`before`, requires `freeNames` unchanged (no binding added or removed),
every moved `var` preceded only by preamble statements, and undoing the
class (wrapper to named function, `var` to declaration) to print as
`before` up to the order of the restored root declarations. *Rejected:*
`Object.defineProperty(_fnN, "name", {value: raw})` -- exact too, but it
reads the global `Object`, which an earlier rename in an enclosing function
could have captured, needs a separate statement per function, and reads
worse than the literal. Wiring (land3-1213): `classifyAll` routes a
`captures-free-name` or `duplicate-name` candidate whose `nameOnlyRefusal` is
`null` to the class (both refusals are about a *binding*, which the class never
introduces; fixture 931 has two members both named `probe`). The match carries
`renames` and `nameOnly` side by side; `rewrite` applies the name-only sites
first, then the alpha-renames. `check` dispatches on the class: it recomputes
the name-only sites from `before` (`nameOnlySites`, never read off the match),
rebuilds that half and holds it to `nameOnlyCheck`, and requires the rest of
the difference to `after` to pass the ordinary rename checker. Fixtures 880 and
931 print every source `.name` at v84-v99 with passes on.

**4b. Literal-value names (hunt3-1214, fixture 1020).** The emitter prints
`undefined`, `NaN` and `Infinity` as `lit` nodes, not `ident`s, so
`freeNames` never reports a body's read of them and condition 4 cannot see
the capture: `{undefined: function () { return undefined; }}` was renamed to
`function undefined() { return undefined; }`, which returns itself. These
three names are always classified `captures-free-name` (so the name-only
class gives them `.name` without a binding), and the checker refuses them as
an alpha-rename target.

**R4b (removed, fix1090-1214).** R4b named an anonymous function from its one
`X.key = _fnN` assignment site. That key is a readability name, not the
runtime one: Hermes gives such a function `.name` `""`, and binding the key
made it `"key"` (observable through a `fn.name || fallback` idiom). Anonymous
functions now take the name-only class with `raw` `""` (section 4a).

**4b. Binding names for anonymous declarations (fix1090-1214 follow-up).**
R4b's evidence still names the *binding*: an anonymous declaration the
name-only class prints as `var _fnN = (0, function () {...})` becomes
`var key = (0, function () {...})` when the function's only use anywhere in
the frame (nested closures and its own body included) is one non-computed
`X.key = _fnN` member write. The `(0, ...)` wrapper stays, so no
NamedEvaluation applies and `.name` remains `""`. The key must pass the
rename conditions 3-5 (`IDENT_RE`, not reserved, not an emitter-class or
literal-global name, `renameHygiene` at the root scope), and a name two
bindings, or a binding and a recovered name, would share is refused for all
of them. The rename travels in `renames`; the writer and checker treat the
`init` statement like a `func` one (a pure alpha-rename on top of the
name-only rebuild). A binding with no such write (a `.map(_fnN)` argument)
keeps `_fnN`. Tests: `tests/gate/passes/anon-binding-name.test.ts`.

**Declarations inside an emitter `iife` (integrate-1218, fixture 1852).** The
env wrapper `(function () { ... })()` is an `iife` statement of the root list,
not a function body of its own, so a `function _fnN` declared in it (through
nested `iife`s only) was never a candidate and kept `.name` `_fnN` (1852's
class `C` printed `var _fn3 = class {...}`). Such a declaration is now a
candidate of the root list (`wrappedDecls`); its binder for conditions 4-5 is
the declaring `iife`'s scope (`ScopeIndex.declScopes`), so an outer binding of
the name the wrapper never reads does not block it. Only the binding rename is
taken: a wrapped candidate is never routed to the name-only class, whose
declaration form moves statements within the root list. The checker pairs
wrapped declarations of `before`/`after` in tree order and re-runs
`renameHygiene` with the same binder.

## 5. Writer

Rebuild the root list with `mapStmts`/`mapExpr`, once for the whole batch
(`renameIdents(list, mapping)`): each renamed `func` statement's `name` becomes
its `to`, and every `{k:"ident", name: from}` in the body — including inside
nested `func` bodies, which is where a recursive self-reference lives — becomes
`{k:"ident", name: to}`. Nothing else changes; no statement is added, removed or
reordered.

## 6. Checker

Class: **alpha-renaming** (ladder §4.3). All four obligations, on the whole
root list, for every `(from, to)` pair at once — the pairs are recovered by
diffing `before`/`after` (each `func` statement whose `name` changed), and each
whole-body walk below is done once for the batch, not once per pair:

1. `freeNames(after)` equals `freeNames(before)` with `from` replaced by `to`
   — and `to` was not already in `freeNames(before)`;
2. `to` is not a declared name in `before`, in any enclosing scope the rung can
   see, or in any nested `func` (re-run §4 conditions 4–5 rather than trusting
   the match);
3. printing `before`, and printing `after` with the rename undone, is
   **byte-identical** — implement literally: `printProgram(before) ===
   printProgram(renameIdent(after, to, from))`;
4. the counts match: `identUses(before, from).reads + writes ===
   identUses(after, to).reads + writes`, and `identUses(after, from)` is zero.

Item 3 needs `printProgram` to be a pure function of its argument. It was
not (integrate-1218): its top-level list skipped `printBody`, so a class
constructor declaration printed from the `classCtorDeclSafe` flag the
previous print left behind -- `var C = class {...}` once, `function C()`
the next -- and the check refused every global-code rename in a body with a
class (fixture 1804 at v98/v99 printed `_fn2 _fn3 _fn4 _fn5`). The top
level now goes through `printBody` and the flag is saved and restored
(`tests/gate/emit/print-classctor-toplevel.test.ts`).

`checkBindings` (EM-01) runs over the whole program afterwards and is the
backstop: an undeclared identifier is a hard error, not a degraded output.

## 7. Ordering, refusals, metrics

**Ordering.** `after: ["expr-rebuild", "global-access"]` — the rename must see
the free global names `global-access` exposes, or condition 4 cannot protect
them. `before: ["class-recover"]` (batch 4, which wants named callees) and
before `var-naming` (batch 2): naming a function first means `var-naming` never
spends a name on a register that only held a closure.

**IR ownership.** `ident` names and `func.name` only (ladder §3.2). No
statement order, no expression shape, no comment text.

**Refuse (per-site):** `global-function`, `anonymous`, `unsafe-identifier`,
`reserved-word`, `emitter-name-class`, `captures-free-name`, `already-declared`,
`duplicate-name`. Every refusal leaves `_fnN`, which is
already unique and correct — the fallback costs readability only.

**Obfuscated input.** `.obf` variants carry names like `_0x3a2f`; those are
valid identifiers and will be adopted. That is correct behaviour (it is the
name the bytecode carries) and it is why `string-array-decode` is a separate,
hard rung.

**Fixtures (red→green).** `targets: ["19-var-hoisting", "21-iife-closures",
"22-nested-closures-counters", "17-closure-loop-var"]`, all five versions plus
`.min`/`.obf` — `.min` is the interesting case, since minified bundles often
carry one-letter names that still pass every condition. Unit tests: ≥1 positive
per rule; negatives for a reserved word, a name equal to an exposed global, two
functions sharing a name, and the global function; ≥1 site `check` refuses.

**Corpus metric.** Share of emitted functions whose declaration is `_fnN`:
baseline **0 %** named, target **≥ 80 %** of non-global functions renamed over
`tests/fixtures/constructs/**` at v94 (where the fixture sources use named
declarations), and the count of surviving `_fn` tokens on the RN template
bundle reported in the project status with its abandonment histogram.

**Estimated size:** ~130 lines across `match/rewrite/check`, ~180 lines of
tests.
