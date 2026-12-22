# 24 — `class-recover` (stage B)

**Catalogue row:** 20 ([classes.md](../../lowering/classes.md)). Upgraded from
`✅ single-version` to `✅ verified` by this spec's §1.0 measurement (v98 and
v99 disassembly read and compared), which is what PL-06 requires before the
rung may register at all.
**Fixtures:** `32-class-basic`, `33-class-inheritance-super`,
`34-class-static-members`, `35-class-private-fields`,
`36-class-getters-setters`.
**Ladder row:** `00-LADDER.md` §1.x `class-recover` (batch 4).
**Versions:** **98 and 99** (layout E), not "99 only" — see §1.0.
**Ownership:** §3 — the rung owns the *class-creation statement group* in one
function body: the statement that binds the constructor closure produced by
`CreateBaseClass`/`CreateDerivedClass`, the `Object.setPrototypeOf` pair the
emitter writes for the derived form, and every `Object.defineProperty` whose
target is that group's constructor or prototype value. It owns **no** method
body, no `new` expression, no unrelated `Object.defineProperty`, and no
`X.prototype` assignment that did not come from a class-creation opcode.

This is the largest rung in batch 4: it is the only one that *moves function
declarations* and the only one that deletes call effects. §6.4 records the
consequence — `00-LADDER.md` §4.3 lists it under "expression-only", which its
own checker cannot be.

---

## 1. Idiom evidence
Method: `node src/cli.ts disasm [--force-v98-table] <fixture>/<vNN>.hbc` and
`node src/cli.ts decompile [--force-v98-table] <fixture>/<vNN>.hbc`. Every
block quoted below is real current output of this worktree at `a61d2e0`, not
an illustration.

### 1.0 The version restriction in the ladder row is wrong

Each class fixture's `versions.txt` ends "Only v99.hbc exists in this
directory". That is stale: **all five fixtures have a committed `v98.hbc`**
(`32`, `33`, `34`, `36` also `v98.min.hbc`/`v98.obf.hbc`), built by a
`hbc98-late` pin from the Static-Hermes lineage, which does lower `class`.
Measured:

| Fixture | v98 decompiles | v98 output vs v99 output (`--passes=none`, header lines stripped) |
|---|---|---|
| 32-class-basic | yes | **identical** |
| 33-class-inheritance-super | yes (needs `resolveV98Ambiguity`) | **identical** |
| 34-class-static-members | yes (needs `resolveV98Ambiguity`) | **identical** |
| 35-class-private-fields | yes | same shape; 67 of 243 lines differ, all register allocation (`r4 = undefined` vs `r2 = undefined`) |
| 36-class-getters-setters | yes | **three lines**, all accessor function-table names: v99 `// fn#6 "get area"`, v98 `// fn#6 "area"` |

The 36 difference is the one thing F24-4 must not over-trust: **v99 prefixes an
accessor's role into the function-table name and v98 does not**, so the
descriptor (`{get: …}` / `{set: …}`) is the authority for a member's kind and
the name is only a cross-check. Everything a matcher keys on — install counts,
descriptor shape, prototype links, `new.target` reads — is equal at both
versions in all five fixtures.

and the *disassembly* of `32-class-basic` at v98 and v99 is byte-identical
below the two header lines. `33`/`34` at v98 raise `E_LAYOUT_AMBIGUOUS`
(`[hbc98-late, hbc99-mar2026]` disagree on function ids 0/1) unless the table
is forced — the ordinary v98 ambiguity the gate already resolves with
`resolveV98Ambiguity: true`, not a class-specific problem.

So catalogue row 20 now has the cross-version comparison its `✅ verified`
grade needs, and `Pass.versions` (F7) must accept **98 and 99**, layout E, not
99 alone. What is genuinely absent at ≤96 is the *compiler*, not the shape:
v84/v94/v96 `hermesc` has no class lowering in IRGen at all
(`versions.txt` per fixture, three independent minimal repros recorded there).

### 1.1 The base form — `CreateBaseClass` (sub-form **C1**)

`32-class-basic` v99, `-O` (the committed fixture), opcode counts from our
own disassembler: 1 `CreateBaseClass`, 3 `CreateClosure`, 3 `DefineOwnByVal`,
1 `GetNewTarget`. Current decompiled output, default pipeline:

```js
  // orphan: no closure creation site was found for fn#2
  function _fn2 {
    // fn#2 "distanceFromOrigin"
    "use strict";
    let r0, sqrt, r1;
    r0 = this;
    r1 = globalThis;
    sqrt = Math.sqrt(r0.x * r0.x + r0.y * r0.y);
    return sqrt;
  }
  ...
    r3 = _fn1;
    prototype = r3.prototype;
    Object.defineProperty(prototype, "distanceFromOrigin", {value: _fn2, enumerable: false, configurable: true});
    Object.defineProperty(prototype, "toString", {value: _fn3, enumerable: false, configurable: true});
    Object.defineProperty(prototype, "translate", {value: _fn4, enumerable: false, configurable: true});
```

Three facts the rung keys on, all present above:

* the constructor value is a bare closure reference (`r3 = _fn1`), emitted by
  `src/emit/lower.ts:654`'s `CreateBaseClass` case, which sets operand 0 to
  `id(closureName(fnIdx))` and operand 1 to `prop(R(op0), "prototype")`;
* every method install is `Object.defineProperty(<prototype value>, <key>,
  {value: <closure>, enumerable: false, configurable: true})` — the
  `DefineOwnByVal` lowering, `enumerable: false` being the class-method
  signature (an object literal's own methods are enumerable, §1.5);
* the method functions are emitted as **sibling declarations** (`_fn2`…),
  inside the function that creates them. Before F24-5 (landed 2026-09-05, sha
  26054f9) they carried `// orphan: no closure creation site was found` and sat
  at *module* level: `emitModule` nests a function under the owner of the
  environment it captures, and a method or constructor that captures nothing
  has none, so it looked to the emitter like a function with no site at all.
  The listing above is that older output. Since F24-5 a capture-nothing
  function whose creation sites are all in one function is declared inside that
  function (its body is scope-independent, so any host is valid and the
  declaration is hoisted above every use), which is what puts these
  declarations in `ctx.fnBody` where the rung can move them.

Target shape:

```js
class Point {
  distanceFromOrigin { ... }
  toString { ... }
  translate(a1, a2) { ... }
}
```

The class *name* is not in the JS output at all today; it is in the bytecode
(`// fn#1 "Point"`, i.e. the constructor function's own name in the function
table) and reaches stage B only through F24-4.

### 1.2 The derived form — `CreateDerivedClass` (sub-form **C2**)

`33-class-inheritance-super` v99: 1 `CreateBaseClass`, 2
`CreateDerivedClass`, 5 `DefineOwnByVal`, 6 `LoadParentNoTraps`, 3
`GetByIdWithReceiverLong`, 3 `CreateThisForSuper`. Current output, default
pipeline:

```js
    Dog2 = Dog;
    Object.setPrototypeOf(Dog2, r5);
    prototype2 = Dog2.prototype;
    Object.setPrototypeOf(prototype2, r5 === null ? null : r5.prototype);
    r7 = _fn5;
    Object.defineProperty(prototype2, r9, {value: r7, enumerable: false, configurable: true});
```

`src/emit/lower.ts:661` writes exactly that pair of `Object.setPrototypeOf`
calls plus the `superReg === null ? null : superReg.prototype` conditional.
The pair, in that order, with the same super value, **is** `extends`:

```js
class Dog extends Animal { speak { ... } describe { ... } }
```

Note the method key is a *register* (`r9`, `r8`) here, not a literal — v99
hoists the two repeated method-name strings into registers and reuses them
across all three classes. The matcher must therefore resolve a key through
the enclosing statement list, not assume a literal (refusal R-C4).

`super` itself is **not** owned by this rung (§4, R-C8). It is emitted as
`Object.getPrototypeOf(_e0_0)` + `Reflect.get(..., "speak", r1)` +
`Reflect.apply`, and as `__hbc_b_applyArguments(arguments, Object.getPrototypeOf(_e0_3), undefined, new.target)`
for the implicit derived constructor. Raising those to `super.speak` /
`super(...)` is a separate rung (`super-form`, §6.5) with its own evidence.

### 1.3 Accessors (sub-form **C3**)

`36-class-getters-setters` v99: 5 `DefineOwnGetterSetterByVal`, 7
`CreateClosure`, 1 `CreateBaseClass`. Current output, default pipeline:

```js
    r5 = _fn5;
    r6 = r5.prototype;
    Object.defineProperty(r6, "area", {get: _fn6, enumerable: false, configurable: true});
    r3 = "width";
    Object.defineProperty(r6, r3, {get: _fn7, enumerable: false, configurable: true});
    Object.defineProperty(r6, r3, {set: _fn8, enumerable: false, configurable: true});
    r3 = new r5(4, 5);
```

Two observations that the writer depends on. (a) A get/set *pair* on one key
arrives as two separate `Object.defineProperty` calls, in get-then-set order,
so the writer must merge them into `get width` + `set width` members
rather than emit two class members with the same key from one descriptor.
(b) The accessor functions carry their role in their bytecode names
(`// fn#7 "get width"`, `// fn#8 "set width"`), which F24-4 exposes as a
cross-check on the descriptor.

The emitter leaves a half out of the descriptor only when it can show the
operand register holds `undefined` there, which is the VM's rule (it sets only
the halves that are not `undefined`). Writer-only evidence ("every write of
this register is `LoadConstUndefined`") is not enough: hermesc loads the
`undefined` register once and reuses it after its last use, so since
gen2-1214 the emitter also walks the reaching definitions backwards from the
instruction (exception edges count every write in the throwing block) and
accepts when each one is a `LoadConstUndefined` or the function entry.
Before that, `get a0` + `set a0` in a function that later reused the register
emitted `{get: fn, set: r1}` then `{get: r1, set: fn}`, and the second define
wiped the getter (fixture `1132-class-accessor-undefined-reg-reused`). The
only other output change measured over the 39 accessor fixtures is a
getter-only object-literal property in fixture 320 losing its `set: r2`,
which is the same descriptor for a fresh property.

### 1.4 Statics (sub-form **C4**) — blocked on a real emitter bug

`34-class-static-members` v99 is a class with *only* static members. Its
disassembly:

```
  0005  CreateBaseClass      r2, r2, r1, 1
  000b  LoadConstString      r5, s9 "generate"
  000f  CreateClosure        r4, r3, f2 "generate"
  0014  DefineOwnByVal       r2, r4, r5, 0
  ...
  002e  DefineOwnById        r2, r0, #c0, 6
  0034  DefineOwnById        r2, r1, #c1, 8
```

`CreateBaseClass r2, r2, ...` — **dst_ctor and dst_prototype are the same
register**, because a class with no instance members never needs the
prototype and hermesc reuses the register. `lower.ts:654` sets operand 0 to
the closure, then unconditionally sets operand 1 to `prop(R(op0),
"prototype")`, so the second `set` clobbers the first and the constructor
value is lost. Today's output installs every static onto the *prototype*:

```js
    prototype = _fn1.prototype;
    Object.defineProperty(prototype, "generate", {value: generate, enumerable: false, configurable: true});
    _e0_0 = prototype;
    prototype.nextId = 1;
```

It is self-consistent (every later read goes through the same variable, so
the fixture still PASSes), but it is wrong in general — a class that is both
instantiated and has statics would put the statics on instances — and it
makes "is this install static or instance?" undecidable from the AST. Filed
as a `docs/BUGS.md` row (2026-09-05 `class-ctor-proto-alias`); F24-3 is the
fix, and it is a **precondition** for sub-form C4.

### 1.5 What the rung must *not* touch

The same fixture 36 contains an object literal with accessors, three lines
above the class:

```js
    r1 = {_celsius: 0};
    Object.defineProperty(r1, "celsius", {get: _fn1, set: _fn2, enumerable: true, configurable: true});
```

Same helper call, same descriptor keys — but `enumerable: true` and no
class-creation opcode produced `r1`. It must survive untouched (R-C1). This
is the negative evidence that provenance (F24-2), not shape, has to drive the
match: shape alone cannot separate `Object.defineProperty` on a class
prototype from `Object.defineProperty` on any other object, which is exactly
the ES5-transpiled-class form real ≤96 bundles are full of.

### 1.6 Instance fields, and why they are not visible

`docs/lowering/classes.md` describes an
`<instance_members_initializer:Point>` function called first from the
constructor. That is the `-O0` shape. The committed fixtures are `-O`, and at
`-O` hermesc has inlined it:

```js
  function _fn1(a1, a2) {
    // fn#1 "Point"
    "use strict";
    let obj;
    obj = {__proto__: new.target.prototype, x: 0, y: 0, label: "point"};
    obj.x = a1;
    obj.y = a2;
    return obj;
  }
```

and for a class with no fields:

```js
    prototype = new.target.prototype;
    create = Object.create(prototype === null ? null : typeof prototype === "object" || typeof prototype === "function" ? prototype : Object.prototype);
```

So in the shipped fixtures a constructor is an ordinary function that
allocates its own `this` from `new.target.prototype` and returns it. Turning
that into a class `constructor(a1, a2) { this.x = a1; ... }` plus field
declarations `x = 0; y = 0; label = "point";` is sub-form **C5**, and it is
the one sub-form that rewrites a *method body* (the allocation prologue
disappears, the local becomes `this`, the trailing `return <local>` becomes
implicit). §6.4 proposes deferring C5 to its own spec; C1–C4 emit
`constructor(...)` unchanged, i.e. a class whose constructor still allocates
explicitly, which is valid JS with identical behaviour only if the allocation
prologue is kept — see R-C9.

### 1.7 Private fields — refusal

`35-class-private-fields` v99 lowers `#balance` to a module-level
`Symbol("#balance")` plus `Object.defineProperty(r1, r3, {value: r0,
writable: true, enumerable: false, configurable: false})` inside the
constructor. That is not a class-body member install (it targets the
*instance*, from inside the constructor) and the key is a runtime symbol.
Refused wholesale (R-C6); the class head itself (C1) still recovers, and the
`#`-field installs stay as they are.

**How `private-fields` reads that shape.**
The rung this spec hands the shape to keys every candidate on the name the
*class members* see the symbol under, which is an env slot. hermesc writes
that slot in either of two spellings, and only the first was recognised until
now:

```
_e0_0 = Symbol("#x");                  // one store (fixture 35)
let r5 = Symbol("#x"); _e0_0 = r5;     // two (fixture 81, and most of the
                                       //  react-navigation bundle)
```

The two-store spelling appears when the register is read again in the defining
frame. `findCandidates` now follows exactly **one** register hop into an env
slot -- the same one-hop rule `derefChain` states in
`src/passes/super-call/match.ts` -- and drops the hop the moment that register
is written again before the slot store. Inside the constructor the further
`r4 = _e0_0;` copy needs nothing new: `foldInBody`'s ordered alias scan already
resolves it, which is why rooting the candidate at the slot is the whole fix.

Because the fold now retires two stores rather than one, `foldOne` ends with
**R-PF1 (defining-frame escape)**: after the rewrite, neither the slot nor the
register may still be mentioned anywhere in the defining frame, or the name is
refused. This is a soundness rule, not tidiness. The shape that leaves a
mention behind is hermesc *inlining* a construction of the very class being
folded into the frame that defines it (`r4 = Reflect.construct(Object
.getPrototypeOf(B), [...], B); Object.defineProperty(r4, r5, {...});`): that
object never runs the real constructor, so it never receives the class's
private-field brand, and folding the class's accessors to `this.#x` makes its
reads throw -- the same hazard `isThisArg` refuses inside the constructor, one
frame out. Fixture `81-derived-ctor-private-fields` is exactly that shape and
therefore keeps its symbol-keyed output.

**Only the candidate's own creation is deleted (huntg-1214, fixture 1201).**
hermesc recycles a register once the private name in it is dead, so one
register may create two DIFFERENT classes' names in one frame (`r6 =
__hbc_privName("#x"); _eS = r6; ... r6 = __hbc_privName("#c"); _eT = r6;`).
The fold of the first deleted every privName store to the register, so the
second class's name was never created and its constructor threw. The creation
the fold deletes is now exactly the store its register hop `<slot> = <reg>`
reads (no write of the register in between, the same one-hop rule as
`findCandidates`), or, with no hop, a store of the candidate's own `#name`.

**R-PF1 is def-use (2026-11-09).** What counts as a surviving reference is
decided per name. The *env slot* keeps the strict rule: any mention left
anywhere, nested closures included, refuses -- a slot is a frame-shared
binding a closure may read at any moment, so no ordering inside one frame
covers it, and hermesc gives each binding its own slot, so a slot is never
recycled. The *register* only refuses for a read the symbol's own store still
reaches. Argument: the defining frame's top-level list is straight-line (a
later index runs only after every earlier one has finished; a `break` out of a
labelled block only moves forward), and no closure can name a register. So a
top-level plain store `r = e` whose `e` does not read `r` kills the symbol for
every later statement, and a later read of `r` sees that store's value, never
the symbol. Anything else that mentions `r` between the creation and that
kill (a read, or a write inside an `if` or loop that kills only on some
paths) refuses. So does a mention *before* the creation, because the list may
be a loop body entered again with the symbol still in `r`. When the matched
list is not the whole function body (a class inside `L0: {...}`), a mention
of `r` anywhere else in the frame refuses, because a register is frame-wide.
That last case was a real gap in the old rule: it only looked inside the
matched list. A recycled register keeps its declaration. Fixtures
`90-inlined-new` and `94-private-field-register-reuse` (where inline-new
rebuilt the inlined construction that last read the register) now fold.
`95-private-field-inlined-escape` (a constructor with a loop, which inline-new
refuses R-IN1, so the inlined copy's symbol-keyed install stays) still
refuses. Folding 90/94 also exposed hermesc's double-initialisation guard
ahead of an install (`if (hasOwnProperty.call(this, sym))
throwTypeError("Cannot initialize private field twice.")`; at v98 in derived
bodies the test goes through a register). It is now dropped with the install
it guards, because the field declaration's own PrivateFieldAdd makes that
check natively. Left behind, it read `#x in this` after the field existed and
threw on every construction, and the checker did not notice (it re-derives
the fold, it does not run it). Only the expected.txt run caught it. Any other
brand test on `this` ahead of the install refuses the name.

**Functions declared in a member (2026-11-09).** `foldInBody` used to leave
a nested `function` statement in a member untouched, so its `o[_eD_S]` reads
survived and R-PF1 refused the whole name -- the largest part of the
`defining-body-escape` residue on react-navigation (section 9.5). Such a
function is lexically inside the class, so `#x` is in scope there; it is a
separate Hermes frame, so none of the member's register aliases reach it, and
it is folded as its own body starting from the slot alone (installs refuse).
It refuses the name when it names any other live alias of the member (an env
slot copy the fold would delete) or is a `sameFrame` closure. A function that
captures nothing is hoisted by hermesc into the *defining* frame, outside the
class body, where `#x` is not valid syntax; it keeps its mention and R-PF1
still refuses (fixture 109-private-field-hoisted-function). Two smaller
changes were needed to fold fixture 100. (1) When the matched list is a
labelled block placed directly in the function body, the register scan no
longer refuses for any mention outside the list. That block runs once per
call. So statements before it cannot observe the symbol, and the statements
after it (where its end and every `break` out of it continue) must kill the
register before reading it, by the same top-level rule. (2) The checker's
free-name obligation is scope-naive. A folded constructor's `let r3 = _eD_S`
was the only "declaration" of `r3` inside the matched list, so the frame's
own register `r3` read as newly free. A name now passes when the function body
declares it at top level and no mention of it is left inside a nested function
or class.

**review-1110: private reads and writes are own-only and throw.** Hermes
`JSObject::getPrivateField` / `setPrivateField` look the name up on the
object's own properties and throw a TypeError when it is absent; the
interpreter throws first for a non-object base. The symbol lowering
`obj[sym]` read `undefined` (or a prototype's field) and `obj[sym] = v`
created the field on a foreign object. `GetOwnPrivateBySym` /
`PutOwnPrivateBySym` now lower to the `__hbc_privGet(obj, sym)` /
`__hbc_privSet(obj, sym, v)` helpers, which `private-fields` folds to
`obj.#x` / `obj.#x = v` exactly where it folded the member form, and
`call-shape` R3e keeps the helper read in statement form as it did the member
read (fixture 112). Fixture `342-private-field-missing-throws` (foreign,
primitive, prototype-inherited and same-named-nested-class receivers);
negative control `343-private-return-override-stamp`. The symbol
representation still differs from the VM on a Proxy, on a frozen object, and
in `Object.getOwnPropertySymbols` (docs/BUGS.md).

**Comma copies (2026-11-30).** hermesc loads the symbol into a register only
on the branch that reads the field, so `a ?? this.#x` decompiles to
`a ?? (r2 = _e0_1, __hbc_privGet(r3, r2))`: an alias copy that is a sequence
element, not a statement, which the statement-level alias rule never saw (the
largest `instance-member-other-escape` shape on the real-app example). Inside
a plain statement (expression, `let`, `return`, `throw`) the copy is dropped
and `r` read as an alias in the rest of that sequence under the R-PF1 def-use
rule applied to `r`: the statement writes `r` once (the copy), every read of
`r` in it is a later element of the same sequence, and no read after the
statement is reachable from the copy -- walking the continuation outwards, the
first mention of `r` must be a plain store that does not read it with no
`break`/`continue` passed on the way, any other mention in an enclosing loop
(body, test, update) refuses, and a frame with a `try` refuses. Fixture
`680-private-field-comma-copy`.

### 1.7.1 Private methods (2026-11-09, folded)

**Problem.** The 46 react-navigation `defining-body-escape` refusals that
section 9.5 (f) and the BUGS row put down to "a function hermesc hoisted into
the defining frame" are not ordinary member functions. Every one sits in one of
four frames (fn#1564 14, fn#1566 12, fn#1572 4, fn#1574 16) whose class has
PRIVATE METHODS. hermesc lowers `#m(...) {...}` to: a brand symbol
`_eD_B = Symbol("<ClassName>")` (no `#`), installed by the constructor like a
field (`defineProperty(this, B, {value: undefined, ...})` behind the
double-init guard, ahead of every field); a function `function _fnK(...)`
(original name `"#m"`) created once in the defining frame and stored after the
class in a slot `_eD_M = _fnK`; and at each `recv.#m(args)` a brand check
`L: { t = hasOwnProperty.call(recv, B); if (t) break L; t =
throwTypeError("Private element not found"); break L; }` followed, possibly
several statements later, by `Reflect.apply(_eD_M, recv, [args])` (one check
can cover two calls). The method body reads the class's private fields
(`r3[_e1952_13] = r5.state`) from outside the class body, so every field it
touches keeps a surviving slot mention and R-PF1 refuses it. hermesc inlines a
private method it can (fixture 102's first draft, a non-recursive `#bump`,
left only the brand checks behind), so the corpus shape is a method too big or
recursive to inline. Fixture `102-private-method` (a recursive `#bump`) is the
shape; `tests/gate/passes/private-methods.test.ts` pins it as refused and
correct today.

**Choice.** A private-methods step in `private-fields`, ahead of the field
fold, for a class whose brand B and every method slot M meet all of: B's only
writes are its creation and the constructor install; every M is written once,
by `M = _fnK` in the matched list after the class, with `_fnK` a function
declaration in that list whose recorded name starts with `#`; every read of B
is the first argument of a brand check's `hasOwnProperty.call(x, B)`; every
read of M is (directly or through one register hop) the callee of
`Reflect.apply(M, recv, args)` with `args` an array literal. Then: (1) the
function moves into the class as `#m(params) { body }` (its body becomes a
member body, so the field fold reaches it like any other member); (2) the
install of B and its guard are deleted from the constructor; (3) each
`hasOwnProperty.call(x, B)` becomes `#m in x` for any method `#m` of the class
(the brand test stays where it was, so its throw keeps its position relative
to every other effect; the native class installs the brand at the same point
in construction, before the fields); (4) each `Reflect.apply(M, recv, [a...])`
becomes `recv.#m(a...)`, only when a brand check on the same `recv` register
dominates it with no write to that register in between; (5) B's creation, the
slot stores and the slots' `let`s go. Anything else refuses the whole class's
methods, and then the fields those bodies touch stay refused as now.

**Soundness.** Identity: a native private method is one function object per
class evaluation, shared by every instance -- exactly the lowered form's one
`_fnK` closure per defining-frame run, so (1) changes no observable identity
(this is why the ordinary-function "move it back into the member" rule
considered first is NOT needed and would be unsound for an escaping function:
that one would become a fresh closure per call). Scope: `_fnK`'s free names
resolve in the defining frame; inside the class body they resolve the same
unless a name is the class's own inner binding, which refuses. `this`: the
lowered call passes `recv` as `this`, as `recv.#m()` does. Brand: B is written
only by the constructor install, so `hasOwnProperty(x, B)` is true exactly
when x was constructed by this class, which is `#m in x` (proxy and
`Object.create` objects are false in both). (4) needs the dominating check
because `recv.#m` re-checks the brand and would throw where the lowered call
would run the body with a foreign `this`; given a dominating successful check
on the same unmodified receiver, the re-check cannot fail (a brand is never
removed), and the argument expressions are evaluated after it in both forms.
The thrown message differs only when it never happens.

**Rejected alternative.** Moving an ordinary hoisted member function back
into its member (the item as first briefed): zero of the 46 frames are that
shape, hermesc inlines a hoisted function that is only called directly, and
one that is used as a value (fixture 101) escapes, where the move would
change identity.

**Acceptance.** Fixture 102 at v98/v99 decompiles with `#bump(a1) {...}` in
the class, no `Symbol("#n")` and no `Symbol("Counter")`, prints expected.txt
under the real VMs with `--passes=on`, T2 PASS; a negative twin where the
brand symbol or method slot is read anywhere else (an inlined construction in
the defining frame, as fixture 95) stays refused and runs; measured as the
refusal table plus `roundtrip-corpus --passes on` on react-navigation.
**Mentions before the creation (2026-11-09).** R-PF1's register scan counted
any mention of the register ahead of the `Symbol()` store, because the list
may be a loop body re-entered with the symbol still in it. That holds only
for a re-entered list. The function body, and a labelled block directly in it,
run once per call, so statements before the creation have completed and
cannot observe it; there the earlier mentions no longer count. This was the
remaining refusal on the six R-IN1 frames once section 9.2 (6) rebuilt their
construction (hermesc had used the register for `Object` first).

**Closures in the template (integrate-1218).** Since fix1804 joins a
non-capturing closure created both in a constructor and in its inlined copy,
the template holds a function expression where it used to read a hoisted
`_fnN`, and R-IN1 refused it (fixture 110 kept `Reflect.construct`). A
function expression is now admitted when no constructor local is free in it
(and it is not the generator resume dispatcher); `eq` compares two of them
whole, an emitter `_fnN` own name and none counting as equal (one copy may
already be through fn-naming). The template's `let t = <closure>; S(t)` --
`t` read once, by the next statement, not in a NamedEvaluation position --
is folded first (`foldFuncTemps`), since the calling frame's copy is already
folded and the comparison pairs statements 1:1.

**Loops in a member (2026-11-09).** A member that reads `#x` inside a loop
copies the symbol from its slot into a register in the loop body (`r12 =
_eD_S; r12 = list[r12];`). `foldInBody` scanned a loop as one leaf, so the
slot read survived and R-PF1 refused the name (4 of the react-navigation
`defining-body-escape` residue). Worse, an alias copied *before* a loop and
read inside it had its copy dropped while the read stayed `this[r]`. A
`while`/`do-while`/`for` without an init is now folded with the aliases held
at its entry, because two rules make that set exact on every iteration
without a fixed point: (i) an entry alias the loop writes anywhere refuses the
name; (ii) every alias copy inside the loop must be *confined*, killed by a
plain store to the same register later in the same list with only plain
statements between (no `if`, loop, label or jump), so no copy's value reaches
the back edge, a `continue`, a `break` or the code after the loop. An install
inside a loop refuses (it runs zero or many times, a field declaration once),
register values (`list = this`) the loop rewrites are dropped, and a frame
with a `try` is not reasoned about. Rejected: a fixed-point alias analysis
over the loop's back edges; the confined shape is all hermesc emits here and
the conservative rule needs no join. Fixture 112-private-field-loop-copy
(`for-in` lowered to `while (true)`, and a `do-while`);
`tests/gate/passes/private-fields-loop.test.ts` adds hand-built refusals
(back-edge carried, carried out of the loop, `continue` before the kill,
entry alias overwritten).

**Hosted slot escape (2026-11-09, pf-hosted-r1).** R-PF1's slot rule says
"any mention left anywhere", but `foldOne` only scanned the list it matched.
When hermesc hosts the class in a labelled block placed in the function body,
a function declared in a member that captures nothing of it is hoisted to the
body's top level, outside that block, and still reads the slot
(`return a1[_e0_0];`). The fold deleted the slot's only store, so that
function read `o[undefined]`: fixture `180-private-field-hosted-hoisted-escape`
printed `sum: NaN` at v98 and v99 with passes on. Only the checker's parse of
the list alone had hidden the gap, and only when the block held a `break` to
its own label. `foldOne` now also counts the slot's mentions in the function
body outside the matched list (nested functions included) and refuses if
there are any. The hosted private-method path passes the brand's fold a frame
without the method functions it is moving into the class. Otherwise the new
check would count `#m`'s own brand test as an escape (fixture
`181-private-method-hosted`, which folds at v98/v99; `182-private-method-
register-hop` folds `#step` through a recycled hop register at v99, and at
v98 stays refused because `pm-undominated-call`, where hermesc inlines
`#step` into `bump`). The shape is real. In react-navigation fn#142, the class
`t extends Error` (`#r`, `#e`) sits in `L0: {...}` and a top-level `clone`
inlines `Reflect.construct` of it with symbol-keyed installs on an object that
never ran the constructor, which is fixture 81's hazard. `foldOne` used to fold
`#e` there, and only the parse failure on `break L0` stopped it. Measured
(before = the merge of origin/main into passes-private-methods, clean
worktrees): refusal table `folded` 61 -> 60, `defining-body-escape` 22 -> 23
(that frame, now classified R-IN1), `pm-folded` 2, `pm-slot-escape` 3, both
unchanged; `roundtrip-corpus --passes on` IDENTICAL 6590 -> 6590 of 14437,
DIFFERENT 7847, bucket `diff:GetOwnPrivateBySym/GetByVal` 116 -> 116 (no
output changes). The 3 `pm-slot-escape` rows (fn#1566 twice, fn#1572) are
method-slot reads in two places. Some are in closures nested in a member
whose receiver is `this` read back through an env slot (`r3 = _eK_6`).
Others are in an async member's generator dispatch, where the slot load and
its `Reflect.apply` sit in different blocks. Folding either needs a new
argument (a slot that holds `this` is stable, or dominance through the
dispatch loop), so both stay refused.

Spec 27 §11 (closure creator placement) later emitted a closure created in
one member inside that member, so the original fixture-180 `pick` (declared
in `sum`) stopped escaping and the fold there became sound. The test no
longer had anything to catch. Fixture 180 now creates `pick` in the `sum`
computed key (`[(pickRef = function pick(o) { return o.#v; }, "sum")]`). Its
only creation site is the global frame, which is the slot's home, so §11
never moves it and it stays at the body's top level. `static peek` (and
its `inner`) is emitted there too. With `mentionedOutsideList` disabled the
fixture prints `peek: NaN` / `sum: NaN` (trace DIVERGENT) at v98 and v99.

**As implemented (`src/passes/private-fields/methods.ts`, run first inside
`foldAll`).** The method slot store may go through one register
(`r3 = _fnK; ...; M = r3;`, the register read nowhere else), the same one-hop
rule as a symbol. Dominance is a forward scan per frame (each member body and
each function nested in one, which has its own registers): a brand-check
block (`L: { ...; t = hasOwn(recv, B); if (t) { break L; } (literal stores)*;
[x =] throwTypeError(...); break L; }`, no other exit from `L` before the
check, B direct or through a register the block's prefix proves holds it)
adds `recv` to the proven set once the block completes; after an `if` or a
labelled block the state is the meet of every way out (arm ends and every
`break` to the label); a loop, `try` or `switch` is entered with every fact it
might kill already killed. A register that held a method through a dropped
store on some but not all paths is "maybe", and any read of it refuses. The
brand is folded by `foldOne` itself (candidate flag `brand`), so it gets the
field fold's own install/guard handling and R-PF1; the field declaration that
produces is discarded, and the fold must not add any `.#m` member (B is never
a property key). The **hosted shape** (class and slot stores inside a labelled
block placed directly in the function body, method functions at the body's
top level) is matched on the whole-body visit (`foldHosted`), which then runs
the field fold on the new block and requires no mention of a method slot,
the brand or a folded field slot anywhere else in the frame. Refusal codes
(all-or-nothing per class; `tools/passes/private-fields-refusals.ts` lists
them as `pm-*` rows): `pm-no-class`, `pm-no-constructor`, `pm-no-brand`,
`pm-method-escape` (a `#` function not stored once into a slot beside the
class, or its hop register read again), `pm-slot-rewritten`, `pm-inner-name`,
`pm-undominated-call`, `pm-slot-escape`, `pm-brand-escape`. Observed and NOT
folded: a static private method -- hermesc checks the brand on the class but
passes `0` as the `Reflect.apply` receiver (the body never reads `this`), so
no check dominates the call (`pm-undominated-call`); a private getter was
inlined by hermesc in every probe. Fixture `103-private-method-escape` (the
method also read as a value through a getter) stays refused and runs.
Measured on react-navigation-example-0.85.3 (before = 022e26b, clean
worktrees; `private-fields-refusals.ts --inline-new`): candidates 142 -> 132
(method-frame rows now classify after the fold), `folded` 36 -> 51,
`defining-body-escape` 64 -> 34, new rows `pm-folded` 2 (frames), `pm-slot-escape`
3; `roundtrip-corpus --passes on` IDENTICAL 6272 -> 6272 of 14437 (43.44 percent; no function flips to IDENTICAL yet: the folded classes' other differences remain), DIFFERENT 8165, bucket `diff:GetOwnPrivateBySym/GetByVal` 140 -> 130.

### 1.7.2 Field initialiser lift rule (2026-11-24)

`private-fields` turns the constructor's install (`Object.defineProperty(this,
sym, {value: v, ...})`) into a field declaration. A field initialiser runs in
the class scope at construction start (right after `super()` returns in a
derived class), not where the constructor body computed `v`, so the value is
lifted into `#x = <init>` only when both hold (`liftable` in
`src/passes/private-fields/match.ts`):

1. **Closed.** The resolved initialiser reads no name the constructor binds or
   assigns -- registers, parameters, nested declarations, any env slot it
   writes -- and no `arguments`, `super` or `new.target`.
2. **Ordered.** The install sits in the constructor body or in labelled blocks
   nested in it (never under an `if` or loop), and between the constructor's
   start (or its `super(...)` call) and the install there is nothing with an
   effect: only declarations, plain stores of a literal, name or `this`, other
   private installs of such a value and their double-init guards. The store the value
   came from counts only if it is claimed (deleted with the install); an
   unclaimed source would be evaluated twice.

Otherwise the field is declared without an initialiser (`#x;`, whose
PrivateFieldAdd runs ahead of every statement that could observe it) and the
install becomes `this.#x = v;` in place, keeping the constructor's evaluation
order and its registers. The checker re-checks rule 1 on its own (a
scope-naive `freeNames` cannot: the constructor's `let r3` makes a field's
`r3` look bound). Found on a whole-file decompile of RN 0.85.3's performance
polyfill: `#e = new r3();` with `r3` a constructor register, so every
construction threw. Fixture 480-private-field-ctor-local-init,
`tests/gate/passes/private-fields.test.ts` ("lift rule").

### 1.7.3 Private-name representation (privwm-1213, landed 2026-12-13)

**Problem.** `src/emit/lower.ts` lowered a private name to a `Symbol` and its
field/brand to a symbol-keyed own property. Where `private-fields` does not
fold the class back to `#x` that differs from the VM: a Proxy's traps run and
`#x in proxy` is true (VM: false, a TypeError on access, no trap), a frozen
object returned from a base constructor cannot be stamped (VM: it can), and
`Object.getOwnPropertySymbols`/`Reflect.ownKeys` list the field (VM: hidden).
Fixtures 790-792, `tests/gate/emit/privwm-1213.test.ts`.

**Choice.** One `WeakMap` per private name, through five helpers:
`CreatePrivateName` -> `__hbc_privName("#x")` (a WeakMap carrying
`description`, which `private-fields` reads as the name; a method brand keeps
its class-name description), `AddOwnPrivateBySym` -> `__hbc_privAdd(obj,
name, value)` (TypeError if already present), `Get`/`PutOwnPrivateBySym` ->
`__hbc_privGet`/`__hbc_privSet` (TypeError on a primitive base or a missing
entry), `PrivateIsIn` -> `__hbc_privIn(obj, name)` (TypeError on a primitive,
else `WeakMap.has`). Argument positions match the old shapes (`[obj, key,
value]`), so `private-fields` swaps its four shape recognisers
(`privateSymbolName`, `brandSymbolName`, `hasOwnCall`, the install matcher)
and nothing else. The folded `#x` output is unchanged.

**Rejected.** Keeping symbols and patching each divergence (a Proxy check in
every helper, `Object.isExtensible` workarounds): reflection can never be
hidden for a real property, so only a side table is faithful.

**Interactions (closed at landing).** The install is now a call with a plain
identifier callee, where `Object.defineProperty`'s member callee used to stop
`expr-rebuild` R1a from folding a single-use value into it
(`__hbc_privAdd(this, r4, new r2())`); `inline-new`'s lock-step comparison then
no longer matched the caller's copy (fixture 680, R-IN2). `expr-rebuild` now
refuses that site (`private-install`: a value consumed by a `__hbc_privAdd`
stays in its register, as before). And in fixture 480 the brand-test store
`let rT = __hbc_privIn(this, r); if (rT) {throw}` is no longer renamed away
from a register name, so `private-fields`' checker (`droppedBrandStoreLive`)
counted the deleted guard's own read of `rT` as live. The checker now asks
liveness from after that guard when the fold deleted the guard too and its arm
does not mention `rT` -- the matcher's own `deadAfter(stmts, i + 2, ...)`;
every other read still counts. Fold count on the construct fixtures is
unchanged: 77 unfolded names, 402 `#name` tokens (v98/v99, passes on).

### 1.8 Corpus reach

`tests/fixtures/bundles/rn-template-0.72/index.android.hbc` is v94 (layout C), so it has
**zero** `CreateBaseClass`/`CreateDerivedClass` sites: this rung cannot change
that bundle's output at all. Its 11 `Object.setPrototypeOf` calls are
Babel-transpiled ES5 classes with no class opcode behind them, and are
precisely what R-C1 must refuse. Consequence for §6.1: the rn-template golden
hash does **not** change.

---

## 2. Pass placement

Placement lives in `src/passes/ladder.ts` (the pass object carries only
`stage: "B"`, `catalogue: [20]` and its matcher; ordering and gating are the
ladder entry's):

```
{ pass: classRecover, spec: "passes/24 §2",
  after:  ["expr-rebuild", "global-access", "call-shape", "object-literal"],
  before: NAMING,                       // ["fn-naming", "reg-split", "var-naming"]
  gate:   V98_LAYOUT_E }                // { minHbc: 98, layouts: ["E"] }
```

* **Structure-recovery block, before the renaming block.** D23: a
  structure-recovery rung runs while every register still carries its original
  bytecode identity, and this rung reads register identity twice over (it
  follows the `CreateBaseClass` destination registers through
  `Object.defineProperty` targets, and it resolves a register-held method key
  as in §1.2). `reg-split` renaming those registers per store is exactly the
  corruption D23 exists to prevent (`docs/BUGS.md`'s P-11b row, `jsx-recover`).
* **This contradicts the ladder row's `after: [call-shape, fn-naming]`** and
  `src/passes/fn-naming/index.ts`'s comment ("When either lands, the ordering
  should be enforced from its own side (`after: ["fn-naming"]`)"). Both
  predate D23. The rung does not need `fn-naming`: every
  member name comes from the `Object.defineProperty` key, and the class name
  comes from the constructor's bytecode function name (F24-4), never from a
  recovered identifier.
* `after: ["object-literal"]` is load-bearing: the descriptor argument
  `{value: _fn2, enumerable: false, configurable: true}` is an `object` node
  only once `object-literal` has folded the stores that built it. Before that
  the matcher would see a bare register.
* `after: ["call-shape"]` keeps the ladder row's one true dependency: the
  derived form's super-constructor call and the accessor installs can arrive
  as `Reflect.apply(...)` shapes until `call-shape` has normalised them.

### Framework changes

* **F24-1** (`src/emit/ast.ts` + `src/emit/print.ts`): there is **no class
  node in the AST today** — `grep 'k: "' src/emit/ast.ts` has no `class`.
  Add
  ```ts
  { readonly k: "class"; readonly name: string | null; readonly superClass: Expr | null;
    readonly members: readonly ClassMember[] }
  ```
  as an `Expr`, plus a `{ k: "classdecl"; name: string; value: Expr }` `Stmt`
  for the declaration position, and
  ```ts
  interface ClassMember { readonly kind: "method" | "get" | "set" | "field";
                          readonly static: boolean; readonly computed: boolean;
                          readonly key: Expr; readonly value: Expr | null }
  ```
  Printer obligations: a class *expression* in statement position is
  parenthesised; a computed key prints `[k]`; a `field` with a `null` value
  prints `key;`; member order is the array order (source order matters for
  fields). `sameShape`/`effectSequence` must learn the node — a class body's
  member *values* are not evaluated at class-definition time except for
  computed keys and field initialisers, which is what makes the rewrite
  effect-neutral, and the effect model has to say so rather than assume it.
* **F24-2** (`src/emit/lower.ts` + a new `Origin` variant): provenance for the
  class-creation opcodes. The lowering must record, per site, `{ ctorFnIdx,
  ctorReg, protoReg, superReg | null, derived: boolean, offset }` and mark the
  emitted statements with it. Without it the matcher is a shape heuristic over
  `Object.defineProperty`, which §1.5 and §1.8 show is unsound (an
  ES5-transpiled class and a real class are the same shape).
* **F24-3** (`src/emit/lower.ts:654`): fix the `dst_ctor === dst_prototype`
  clobber of §1.4. When operand 0 and operand 1 name the same register, the
  emitter must materialise the constructor into its own binding first and
  install the prototype value separately, so that the two class objects are
  distinguishable. Ships with the `docs/BUGS.md` row and its own regression
  test; **C4 is refused until F24-3 lands**.
  **F24-3 landed 0f1919d** (2026-09-05): confirmed against the
  MIT-licensed Hermes VM source (`Interpreter-slowpaths.cpp`'s
  `caseCreateClass` writes the prototype value to the aliased register
  first, then the constructor value LAST -- "Write the result last in case
  it is the same register as the prototype" -- so an aliased register always
  ends up holding the constructor) that the same hazard applies to
  `CreateDerivedClass`, not only `CreateBaseClass`; both cases in
  `src/emit/lower.ts` now only write a separate prototype binding when the
  two operand registers are genuinely distinct, reading `<ctor>.prototype`
  lazily otherwise. New fixture `tests/fixtures/constructs/67-class-static-and-new`
  (both a base and a derived static-only class, each instantiated with a bare
  `new`) exercises both opcodes' aliased shape at v98 and v99; targeted unit
  test `tests/gate/emit/class-ctor-proto-alias.test.ts` asserts the
  install/read shape on fixtures 34 and 67 directly.
* **F24-4** (`src/passes/types.ts`): `PassContext.functionMeta?: (fnIdx:
  number) => { readonly name: string; readonly role: "ctor" | "nc" | "plain" }`.
  Both halves already exist and are simply not reachable from a rung: the
  name is the function-table name, and the role is
  `FunctionHeader.prohibitInvoke` (`src/parse/functions.ts:17`), which
  `src/disasm/print.ts:263` already renders as `nc`/`ctor` and which
  `docs/lowering/classes.md` §4 asked to have identified at
  HBC-FORMAT level rather than read out of disassembler text. `role === "ctor"`
  is the version-native confirmation that the `CreateBaseClass` operand really
  is a class constructor; `role === "nc"` confirms a method.
* **F24-5** (landed 2026-09-05, sha 26054f9, §6.4): the emitter's "orphan"
  hoisting. A method closure consumed by `DefineOwnByVal` used to be emitted as
  a module-level declaration with an `// orphan` comment (§1.1); it is now a
  sibling declaration inside the function that creates it. The rung *moves*
  those declarations into the class body, which is a statement move; if instead
  the emitter kept the closure inline in the descriptor, the rung would be a
  pure expression rewrite. It is the reason for §6.3, and unblocking C1/C3/C4
  is what it landed for.

---

## 3. Ownership, writer, checker

### 3.1 Site

`match(list, ctx)` returns `null` unless `list === ctx.fnBody` (F1). Since
2026-11-09 a group may also sit in the body of a labelled block that is,
through labelled blocks only, a statement of that body: the structurer opens
`L0: { ... }` around the class definitions whenever a later `break` skips to a
shared inlined-constructor brand-check throw, and F1 then recovered no class
at all (fixture 93-class-labelled-block). Such a list is entered at most once
per activation and runs in order until a `break` leaves it -- the property F1
relies on -- and a group is simple statements, so no `break` sits inside it.
The group is walked over a *view*: the function body's `func` declarations
(hoisted, so bound before any statement runs) followed by the block's body;
the checker states its effect obligation over the same view, and obligation 1
(rebuild and compare) still pins every statement of the whole body. One site
per **class-creation group** in that body; a body may hold several (fixture
33 has three). A group is, in statement order:

1. the statement binding the F24-2-marked constructor value (`r3 = _fn1;`);
2. for the derived form only, the two `Object.setPrototypeOf` calls of §1.2,
   contiguous with (1) modulo pure statements, with the same super value;
3. the statement binding the prototype value (`prototype = r3.prototype;`),
   which F24-2 marks as operand 1 of the same site;
4. every `Object.defineProperty(<ctor value | prototype value>, k, d)` whose
   target is (1)'s or (3)'s value, until the first statement that *uses* the
   class in any other way (an instantiation, a call, a store into an
   environment slot, a return).

`Match.data` is the group: the ordered member list, the super value, the
constructor's function index, and the exact statement indices to delete.

### 3.2 Owns

The statements enumerated above, and the sibling `func` declarations named as
descriptor values by those `Object.defineProperty` calls — *only* where the
declaration's name has no other use anywhere in the module view (otherwise
the method is also referenced elsewhere and must stay a declaration; the class
member then holds a reference to it instead of the body, R-C5).

Owns nothing else: no method body (C5 excepted, deferred), no `new`
expression, no `Object.defineProperty` on a value with no class provenance, no
`X.prototype` assignment.

### 3.3 Writer

Substitutes a `class` *expression* for the constructor value in the head
statement's assignment (1) (`r6 = class Name { ... };`), with members in the
order the installs appeared, and deletes the moved `func` declarations. It is
an expression, not a `classdecl` statement, because the constructor value is
register-bound and later statements read that register (`_e0_1 = r6;`); a
declaration would drop the binding. The AST's `classdecl` node prints but no
rung emits it (amendment below; docs/BUGS.md Resolved, re-triage 2026-12-13). Every surviving sub-expression — each method body, each computed
key, the super value — is carried over `===`-identical, never rebuilt, which
is what lets the checker compare by identity.

Getter/setter merge (§1.3): two consecutive descriptor installs on
deep-equal keys, the first accessor-only with `get`, the second accessor-only
with `set`, become two members `get k` and `set k` in that order.

### 3.4 Checker — class-shape (new; see §6.3)

`class-recover` cannot use `00-LADDER.md` §4.3's expression-only obligation:
it *deletes* call effects (every `Object.defineProperty`, both
`Object.setPrototypeOf`) and *moves* function declarations. Its obligation is:

1. **Undo.** Rebuild the deleted statement group from `after` alone — the
   class node carries every input the writer consumed — and require the result
   to deep-equal `before`. This is the strong check: any edit outside the
   declared group fails here.
2. **Effect sequence modulo the declared deletions.** `effectSequence(after)`
   must equal `effectSequence(before)` with exactly the declared
   `Object.defineProperty`/`Object.setPrototypeOf`/prototype-read effects
   removed, in order, and nothing else. The equivalence being claimed —
   "a class body performs the same own-property definitions, with the same
   descriptors, in the same order, that these calls performed" — is stated in
   `check.ts` per member kind (method/accessor: non-enumerable, writable,
   configurable, defined on the prototype; static: on the constructor;
   `extends`: both `setPrototypeOf` links) and must be re-derived from
   `Match.data`, not assumed from the node kind.
3. **Independent re-derivation.** Recompute the group from `before` by §3.1's
   rule and require the same statement index set; require `freeNames(after)`
   ⊆ `freeNames(before)`; require every moved declaration's name to be absent
   from `after`; require `parses(after)`.
4. **Constructor identity.** The class's constructor value must be the
   function index F24-2 recorded *and* `functionMeta(idx).role === "ctor"`
   (F24-4). A mismatch is a refusal, never a warning.

---

## 4. Refusals

Each is a distinct counted `abandoned` reason.

* **R-C0 `no-class-site`** — no F24-2-marked statement in the body: `match`
  returns `null` before reading anything else (PL-08 fixed point).
* **R-C1 `no-provenance`** — an `Object.defineProperty`/`Object.setPrototypeOf`
  whose target has no class provenance. This is the ES5-transpiled-class case
  (§1.8's 11 rn-template sites) and fixture 36's object literal (§1.5). The
  rung is provenance-driven precisely so that this is a refusal by
  construction, not a heuristic.
* **R-C2 `no-function-meta`** — `ctx.functionMeta` absent, or the constructor's
  role is not `"ctor"`. Never guess a class name or a role.
* **R-C3 `group-interrupted`** — a statement inside the group's span reads or
  writes the constructor/prototype value in any way other than an owned
  install, or has an effect that the class body cannot reproduce in the same
  order (any call, any throw, any member write to another object). Refuse the
  whole group; a partially recovered class is never emitted.
* **R-C4 `unresolved-key`** — a descriptor key is a register whose single
  reaching definition is not a literal, or has more than one reaching
  definition. §1.2's `r9`/`r8` are resolvable (one literal definition each);
  anything else becomes a computed member only if the key expression is pure,
  else refuse.
* **R-C5 `method-escapes`** — a descriptor's function value is referenced
  outside the group. Keep the declaration; the member holds the reference
  (`toString: <name>` cannot be written as a class member, so in this case
  refuse the *member*, which by R-C3 refuses the group).
* **R-C6 `private-members`** — any install whose key is a `Symbol("#…")`
  value, or any install inside the constructor body (§1.7). Fixture 35. This
  rung's own refusal here is unconditional and permanent (a private-name
  install is never a class-body member/accessor shape, R-C6 is not "not yet");
  the `Symbol`/computed-member shape it leaves behind is instead folded back
  into real `#name` syntax by a *separate* follow-up rung, `private-fields`
  (`after: [class-recover]`, docs/BUGS.md 2026-09-01 "class private fields",
  landed 2026-09-05) — one recognised private name at a time, refusing (and
  leaving this rung's Symbol/computed-member output untouched) whenever a
  name's reference set is not exactly `CreatePrivateName`/`AddOwnPrivateBySym`/
  `Get`/`PutOwnPrivateBySym`/`PrivateIsIn`, **and whenever the install's own
  target does not resolve to literal `this`** — every constructor this rung's
  own fixtures decompile to (32-36) builds a separate `Object.create(new
  .target.prototype)` stand-in and returns it instead of using `this`, and a
  native private field only ever attaches to the object a class's own
  `[[Construct]]` really brands, so `private-fields` refuses on all of them
  today (T2 equivalence caught the unguarded version, docs/BUGS.md's row
  reopened 2026-09-05; `ctor-this` and `super-call` have since removed the
  stand-in for base and derived constructors, and 2026-09-08 the candidate is
  keyed on the env slot through one register hop, guarded by R-PF1 -- see
  section 1.7). See docs/specs/passes/00-LADDER.md's
  `private-fields` row and `tests/gate/passes/private-fields.test.ts`.
* **R-C7 `enumerable-member`** — a descriptor with `enumerable: true` for a
  method/accessor. Class members are non-enumerable; an enumerable one did not
  come from a class body even if the target has provenance.
* **R-C8 `super-shape`** — reserved: the rung does not raise
  `Object.getPrototypeOf`/`Reflect.get`/`__hbc_b_applyArguments` to `super`
  (§1.2). Those expressions are left exactly as they are inside the moved
  method bodies, which is sound (they do not depend on being lexically inside
  a class) but leaves fixture 33's methods verbose. Counted so the gap is
  visible in the histogram.
* **R-C9 `ctor-allocates`** — the constructor body still contains the
  `new.target.prototype` allocation prologue of §1.6 **and** C5 is not
  implemented. A class `constructor` that allocates its own `this` and returns
  it is still correct (the returned object wins over the implicit one), so the
  rung *may* proceed; it refuses only when the prologue's shape is not one of
  the two §1.6 forms, because then it cannot prove the constructor is
  `new`-safe. Recorded here so the acceptance metrics count it.
* **R-C10 `statics-unfixable`** — a class-creation site whose constructor and
  prototype registers are aliased (§1.4) while F24-3 has not landed. Until
  then, C4 refuses every such site rather than guess which installs are
  static.
* **R-C13 `class-name-captures`** (findings row 13, 2026-12-21) — the class
  name the rung prints (the constructor's NamedEvaluation name, F24-4) is a
  binding visible in every method/accessor body, field initialiser, computed
  key and the `extends` expression. Before this rung no such binding exists,
  so any identifier of that name inside the class resolves *outside* it: a
  host global global-access folded (`{ print: class { who() { print(1) } } }`
  names the class `print`), a program global a later read-folding rung
  folds, or an emitter helper such as `Object`. Naming the class would
  capture that read. The rung therefore refuses the whole group when the
  name occurs as an identifier anywhere inside the class (`classMentions`,
  checked again by the checker). It is placed here rather than in each
  folding rung because it is complete by construction: stage B runs on a
  nested function before its parent is emitted, so every member body is
  final when its class is formed, and this is the one place the binding is
  introduced. Conservative: a member's own local of the same name also
  refuses. Fixture 1950.

---

## 5. Acceptance tests

`tests/gate/passes/class-recover.test.ts`, shipped with this spec ahead of the
implementation: every test that needs the rung is `{ skip: SKIP }` and loads
it through a non-literal dynamic import, so the file typechecks and runs green
while `src/passes/class-recover/` does not exist. The skips are lifted in the
landing commit. Rung-owned properties only — counts, shapes,
regexes, hand-built ASTs — never a whole-output comparison against a shared
fixture (CLAUDE.md testing rules).

Non-skipped today, and still true after the rung lands:

* **§1.0's version claim.** All five fixtures decompile at v98 and produce
  output identical to v99 apart from the header comment. This is the evidence
  behind P-22 and behind row 20's `✅ verified` upgrade, and it is a
  `--passes=none` property, so PL-05 makes it permanent.
* the baseline shapes of §1.1-§1.5, asserted at `--passes=none` (where a
  descriptor key is a register read rather than the folded literal the
  default-pipeline quotes above show): the method-install
  descriptor (`enumerable: false, configurable: true`), the derived
  `Object.setPrototypeOf` pair, the split get/set installs, fixture 36's
  *enumerable* object-literal accessors (the R-C1 negative), fixture 35's
  `Symbol("#balance")` (the R-C6 negative);
* **§1.8's corpus fact**: the committed rn-template bundle is v94 and contains no
  `CreateBaseClass`/`CreateDerivedClass`, so this rung cannot move its golden
  hash;
* **F24-1's premise**: `src/emit/ast.ts` declares no `class` node today, so the
  spec's framework item is real and not a duplicate;
* the catalogue row (20) exists and is `✅ verified` (PL-06 would otherwise
  refuse registration).

Skipped until the rung exists: registry shape and ordering (structure block,
before `fn-naming`); the `versions` predicate rejecting 84/94/96 and accepting
98/99; PL-08 fixed point on a body with no class site; fixture 32/33/36
recovering one/three/one `class` head with the right member counts and zero
surviving owned `Object.defineProperty` calls; fixture 36's object-literal
accessors surviving with the rung *on* (R-C1); fixture 35's private installs
surviving (R-C6); fixture 34's statics landing on the class object once F24-3
lands (R-C10 until then); the checker rejecting a hand-forged `after` whose
member order differs from the install order.

**Metrics to report at landing**, per fixture x version x variant
(`.min`/`.obf` included): class heads recovered, members by kind, surviving
owned `Object.defineProperty` calls, the abandoned-reason histogram, and the
`--passes=none` byte-identity check. Acceptance bar: no fixture loses its PASS
verdict; zero rewritten sites in every fixture that has no class opcode; the
rn-template output hash unchanged.

---

## 6. Needs the maintainers / open questions

1. **Golden hash regeneration — not needed, but confirm.** §1.8: the pinned
   rn-template output hash in `tests/gate/passes/pipeline-speed.test.ts` is a
   v94 bundle with zero class opcodes, so this rung must not move it. The
   implementer must not touch that file; if the hash *does* move, that is a
   bug in the rung, not a regeneration. (Regeneration remains the maintainers' call and
   is batched with the other queued goldens.)
2. **Ordering.** The ladder row and `fn-naming`'s comment both
   say `after: [fn-naming]`; D23 says a structure-recovery rung runs before
   every renaming rung. §2 follows D23. Needs a ruling, and if D23 wins, the
   ladder row and `fn-naming/index.ts`'s comment should be corrected.
3. **Versions.** The ladder row says "99 (≤98 later)" and each
   fixture's `versions.txt` says only `v99.hbc` exists. Both are stale: v98
   builds are committed and identical. Also needs the five `versions.txt`
   files corrected (not done here — they are fixture-build documentation and
   `tests/fixtures/build.sh` owns fixture-build documentation).
4. **Checker class.** `00-LADDER.md` §4.3 lists `class-recover`
   under expression-only, whose obligation this rung cannot meet (it deletes
   call effects and moves declarations). §3.4 specifies a *class-shape*
   checker instead; §4.3's row should be updated when the rung lands, the way
   spec 22 §6.1 handled the same mismatch for `try-shape`.
5. **Scope split: is C5 (constructor + fields) a separate spec?** §1.6. C5 is
   the only sub-form that rewrites a method body, and the only one whose
   soundness argument involves `new.target`. Proposed: C1–C4 in this rung;
   C5 as spec 26 `class-ctor`, after F24-3 and F24-5, with its own fixtures at
   `-O0` (the shipped fixtures are `-O`, which has already inlined the
   `<instance_members_initializer>` the lowering doc describes — so a fixture
   built with `-O0` may be needed to exercise the documented shape at all).
   Recovering `super` (`super-form`) is a third rung, R-C8.
6. **F24-3 is an emitter correctness fix, not a readability one.** §1.4's
   aliasing bug is in `src/emit/lower.ts`, affects `--passes=none` output, and
   has a `docs/BUGS.md` row (2026-09-05, `class-ctor-proto-alias`).
   It should probably land as its own task with its own regression fixture
   (a class with both statics and instantiation, which no current fixture
   has), *before* this rung, rather than inside it.
7. **Does row 20's upgrade to `✅ verified` need a second reader?** The
   evidence is in §1.0 and in the acceptance test, and the confidence key's
   requirement ("read at the versions listed, including at least one
   cross-version comparison") is met — but the upgrade is what unblocks PL-06,
   so it is worth someone else confirming rather than taking on trust.

---

## 7. Landed
* **Sub-form C2 (the derived form) landed.** Fixture 33's `Dog` and `Puppy`
  recover at v98 and v99: both `Object.setPrototypeOf` calls and all three
  method installs are consumed, `extends` comes from the ctor-link call's
  second argument, the class name from F24-4.
* **C1, C3 and C4 refuse**, with two new counted reasons
  (`ctor-not-in-body`, `method-not-in-body`) in the R-C11/R-C12 slots. The
  cause was F24-5, not the matcher: a class method or constructor that
  captures nothing was emitted at *module* level by `emitModule`'s `parentOf`
  (it nests by captured environment, and such a closure has none), so for
  fixtures 32, 34 and 36 the declarations the class body must hold were not in
  `ctx.fnBody` (`docs/BUGS.md` row
  `class-recover-orphan-methods`. **F24-5 landed 2026-09-05 (sha 26054f9)**:
  such a function is now declared inside the single function that creates it,
  the two refusals no longer fire on these fixtures, and the three acceptance
  tests run unskipped and green exactly as written — none was ever inverted or
  deleted. One further bug had to be fixed with it: the class-shape checker
  located the rewritten head at `rebuilt[<count of preceding deletions>]`
  instead of `rebuilt[headIndex - <that count>]`, which on 32-class-basic
  substituted the following statement's effects and counted that statement
  twice ("changed the effect sequence"). `33.obf` still refuses with
  `group-interrupted`, unchanged.
* **C5 and `super` remain out of scope**, exactly as section 6.5 proposed:
  R-C8 (`super-shape`) and R-C9 (`ctor-allocates`) stay refusals, the
  constructor is carried into the class body verbatim including its
  `new.target.prototype` allocation prologue, and fixture 35 is refused
  wholesale (R-C6). Sections 1.6/1.7 are unchanged.
* **Section 3.3's writer form changed** — a `class` *expression* substituted
  into the head statement's assignment, not a `classdecl`, because the
  constructor value is register-bound and read after the group.
* **Rulings applied**: P-21 (D23 wins; the ladder row and
  `src/passes/fn-naming/index.ts`'s comment are corrected), P-22 (v >= 98,
  layout E), P-23 (`00-LADDER.md` section 4.3 gains a *class-shape* checker
  row).
* **Section 1.0 re-checked by a second reader** (this landing): all five
  fixtures decompile at v98; 32/33/34 are byte-identical to v99 below the
  header, 36 differs at exactly the three accessor-name comments, 35 only in
  register allocation. Row 20's `verified` grade stands.

## 8. Aliased superclass register (2026-11-09)

hermesc may give `CreateDerivedClass` the same register as a destination and
as the superclass operand -- `CreateDerivedClass r4, r3, r2, r4, 3` at v98
and v99 once the superclass value is dead after the class exists (fixture
89-derived-class-super-register-alias; fixture 88's `Cond`). The VM reads every
operand before writing either result. The lowering used to write the
constructor into the register first and then read the superclass out of it
(`r4 = _fn3; Object.setPrototypeOf(r4, r4)`), which throws `Cyclic __proto__
value` at `--passes=none`. That was a decompilation bug, not a pass bug. Now,
when the superclass register is also `op0` or `op1`, `src/emit/lower.ts` makes
both links first, through the closure's own binding, and writes the registers
after that:

```js
Object.setPrototypeOf(_fn12, r2);
Object.setPrototypeOf(_fn12.prototype, r2 === null ? null : r2.prototype);
r2 = _fn12;
```

The non-aliased spelling is unchanged byte for byte. `buildGroup` treats that
exact pair as the group's ctor and prototype links. It must sit immediately
before the head, both statements must carry this site's own origin stamp, the
targets must be the head's closure name and its `.prototype`, the second
link's `cond` must test the same superclass expression, and that expression
must be pure and must not mention the closure. The pair is then deleted, and
its superclass expression becomes the class's `extends`. That is sound
because `r2 = class extends r2 {...}` evaluates `extends r2` before the
assignment: an AssignmentExpression evaluates its right-hand side, the class
heritage included, before `PutValue` (ES2024 13.15.2), and no statement
between the pair and the head writes a register. Pinned by
`tests/gate/passes/derived-ctor.test.ts`.

## 9. Inlined construction: `inline-new` (2026-11-09, catalogue R16)

**Problem.** hermesc inlines `new C(args)` of a class whose constructor it can
see, in the defining frame and in functions nested in it: the receiver (base:
`X = C.prototype; X = Object.create(X === null ? null : typeof X === "object"
? X : Object.prototype)`; derived: `P = Object.getPrototypeOf(C); X =
Reflect.construct(P, [args], C)` plus the dead `"super() called twice"` guard)
followed by a copy of the constructor body with `this` := X. The copy keeps a
symbol-keyed private install outside the class, which is what
`private-fields`' R-PF1 (`defining-body-escape`) refuses, and in another frame
a dead `CreateThisForNew` ahead of it (`W_UNPAIRED_NEW`).

**Choice.** A separate rung (`src/passes/inline-new/`), after `class-recover`,
`super-call` and `ctor-this` and before `private-fields`, rebuilds the region
as `X = new C(args)`. It is the only owner of this shape: the other class rungs
rewrite the class node, this one rewrites its *uses*. It works on the defining
frame's body (top level and labelled blocks, as F1) and the top-level lists of
the functions declared directly in it. Rejected alternative: matching the
inlined bytecode against the constructor's bytecode -- the inliner
constant-propagates arguments and re-allocates registers, so instruction
identity fails exactly where the AST comparison below succeeds by tokens.

### 9.1 Candidates

A region starts at a header whose class operand holds a *class token*: the
register a `C = class {...}` store wrote, or an env slot `classBindingSlots`
(spec 28) proves holds that class for the module's life. Base header H-B
needs a class with no `extends`, derived H-D one with `extends`.

H-B also accepts a receiver register different from the prototype's
(`P = C.prototype; X = Object.create(P === null ? ...)`, fixture
108-private-field-nested-function's second `new`). P is then one more
register the region wrote: it holds `C.prototype`, which nothing in
`X = new C(args)` stores, so section 9.2 (5) must prove it dead after the
region or re-store it from a name that still holds the value, exactly as for
any other register; otherwise R-IN5.

The header, receiver and `Reflect.construct` stores may be `let`
declarations (regsplit2-1130): a nested function body has already been
through `reg-split` + `var-naming` when the enclosing function's class rungs
reach into it, so a split single-def web arrives as `let prototype =
C.prototype; let create2 = Object.create(prototype ...)`. A `let` receiver
is rebuilt as `let X = new C(args)`; a `let` P (or any other name the
region declared) is dropped only if nothing after the region in its block
names it at all, since a later bare store would otherwise hit an
undeclared name; else it is re-declared as before (`let P = <value>`).

### 9.2 Soundness: lock-step comparison over value tokens

Both sides are walked once, in order. Each identifier carries a token: `lit:`
(a literal), `id:N` (N unchanged since the scan began), `w:n` (a value written
during the scan), `cls:`, `obj` (the receiver). (1) *Silent* statements --
stores whose value is an identifier or literal, and declarations -- run no
user code; on either side they only update that side's tokens. (2) Every
other constructor statement pairs with exactly one caller statement, compared
structurally with identifiers compared by token; a constructor parameter binds
on first use to the caller token at that position; a constructor free name
(an env slot, `Object`, the throw helper) is resolved in the caller's tokens,
because the class's scope is the defining frame's. After each paired
statement every env slot is re-tokened unknown (user code may have written
it) except slots whose only write in the module is one straight-line store
in the defining frame. (3) `if (E)` pairs with `if (E')` or `A = E'; if (A)`
(either side) and both branches must throw the emitter's TypeError helper
with the same literal message; a caller `break L` stands for the code after
`L: {...}`. A frame containing a `try` is never examined, so a throw's
register writes are unobservable. (4) Arguments: each bound token must be
held, at the header, by a literal or a name (unbound parameters become
`undefined`, trailing ones dropped -- sound because R-IN1 forbids `arguments`).
(5) Every other register the region wrote is dead after it (overwritten
before any read on every path, conservative: a jump refuses), or re-stored
after the `new` from a literal / unwritten name. The constructor that
`new C` runs is the very body compared (the class token proves the callee),
so the region and `X = new C(args)` perform the same effects on the same
receiver. Accepted deviation: an env-slot class binding read before its one
store throws a TypeError in both forms, with a different message.
(6) The derived prefix (2026-11-09). super-call leaves the constructor's own
super-constructor lookup `r = Object.getPrototypeOf(<binding>)` ahead of the
`super(...)` it rebuilt, a call and so not a silent store; R-IN1 refused every
such constructor (all 6 R-IN1 sites on react-navigation, fixture 81 too). The
template prefix now admits it once, when its operand's token is the class
token and `Object` is not a constructor local. It runs no user code (a class
constructor is an ordinary function object, `[[GetPrototypeOf]]` is the
ordinary one) and it is the template's copy of the caller's H-D header store,
so its register takes the header's token. Real code before `super` (fixture
111-inlined-new-derived-before-super) still refuses R-IN1.

### 9.3 Refusal codes (via `ctx.refuse`, counted per site)

| code | meaning |
|---|---|
| R-IN1 | the constructor body has something the comparison does not model (control flow other than a throwing `if`, `return`, a nested function, `arguments`, `new.target`, a write to an outer name), or a derived body without a leading `super(...)` after silent stores |
| R-IN2 | the caller region is not the constructor body (a statement or `if` test differs, an extra write -- 92 and the unit test --, the receiver overwritten, the frame ends first) |
| R-IN3 | an `if` is not the same TypeError throw on both sides |
| R-IN4 | an argument value is held by no name at the header |
| R-IN5 | a register the region wrote is live after it and cannot be re-stored |
| R-IN7 | a constructor free name is declared in the calling frame (capture) |

(R-IN6, a frame with `try`, is silent: no candidate is examined.)

### 9.4 Checker

The rewrite moves effects into the constructor, so `effectSequence` equality
cannot guard it. `check` re-derives the whole fold from `before` and requires
`after` to be identical, then no new free name and `parses`.

### 9.5 Tests and what stays open

`tests/gate/passes/inline-new.test.ts`: fixtures 90 (base + private field, top
level and `open`), 91 (derived, top level and `child`), 92 (a hand-written
look-alike, stays), 93 (F1 labelled block), T2 PASS at v98/v99, both modes
print expected.txt (v99 VM), and a hand-built AST with one extra write between
the create and the body (R-IN2) beside the same shape without it (folded).
Open: (a) the dead `CreateThisForNew` block ahead of an inlined `new` in
another frame stays (it is sound, and the warning is the lowering's); (b) FIXED 2026-11-09: on
fixture 90 `private-fields` refused R-PF1 after the rebuild because the
symbol's register is reused later in the defining frame; R-PF1 is now def-use
for the register (section 1.7);
(c) on 93 `private-fields` refuses `ambiguous-multiple-classes`; (f) 2026-11-09: on react-navigation the `defining-body-escape` residue is mostly private reads in functions, not inlined constructions (docs/BUGS.md row; 6 of 68 were R-IN1, FIXED by section 9.2 (6), fixture 110-inlined-new-derived-residue); (d) a class
whose only prototype member is installed through `C.prototype` directly
(fixture 91's `Base`, 92's `Point` with one method) is refused `no-members`
by class-recover; (e) fixture 89's env-IIFE class is not reached (the class
sits in the spec-27 IIFE's body, a different function body).

## 10. Derived class defined in a helper function (2026-12-13)

docs/BUGS.md row 2026-09-08 reported that a derived class defined inside a
helper function, which returns the class instead of constructing it,
decompiled as `class B extends r1` with `let r1;` never assigned. Fixture
`82-derived-class-in-helper` pins the shape twice. `makePrivate` defines a
derived class with a private field whose superclass is a module-level class.
`makePlain` defines a derived class whose superclass is the helper's
parameter. On 0.1.3 both decompile at v98/v99 with the superclass assigned
before the class: `let r1 = _e0_0; let r1_2 = class Priv extends r1 {...}`.
This holds with and without `skip: ["private-fields"]`, and the program prints
expected.txt. So the row was closed as not reproducing, with the fixture as
the proof (`tests/gate/decompile/regressions.test.ts`). Two gaps remain, and
both are about readability, not correctness. `Plain` stays a
function-plus-`setPrototypeOf` group because class-recover does not raise it.
`Priv`'s `#x` stays a `Symbol("#x")` because private-fields does not fold it.

## 11. Helper-scoped and constructor-only classes (2026-12-13)

A derived class built inside a helper (`function make(S) { class B extends S
{ constructor(a) { super(a); ... } } return B; }`) already recovered when it
had a method; the superclass source (parameter, helper local, module
binding) never mattered, because the group is read from the helper's own body
and `extends` takes whatever expression fed the `setPrototypeOf` pair. What
kept such classes as `function B` + the prototype-link pair was `no-members`:
a constructor-only class has no install after the head, and the rung refused
any group with zero members. That refusal is lifted for **derived** sites. The
class site's provenance (F24-2) and the constructor's `ctor` role (R-C2) are
what separate a class from an ES5 look-alike; the member count adds no
soundness, and the checker's effect obligation (section 3.4) still pins every
statement the group does not own. A constructor-only **base** class still
refuses `no-members`, for readability rather than soundness: `private-fields`
folds a frame only when it holds exactly one recovered class (its
`findClass`), and fixture 81's bare `class A` beside the private-field class
cost the `#x` fold when it was lifted for both (the private-fields gate test
caught it). Lift it once `findClass` picks the class that owns the symbol. In
the same change an `Object.defineProperty` whose target is `<ctor>.prototype`
written in place (no alias register) counts as a prototype install, which
closes item (d) of section 9.5 (fixtures 91/92). Over the v98/v99 construct
builds: `= class` heads 108 -> 118, of them `extends` 42 -> 52; `no-members`
refusals 32 -> 22, `group-interrupted` stays 36; all 74 builds that print a
class still match expected.txt under the v99 VM. rn-template is v94 (section 1.8): 0 before and after. Fixture
800-class-in-helper-recover, `tests/gate/passes/class-recover-helper.test.ts`
(shape at v98/v99, T2 under the Hermes VM with passes none and on).

## 11. The `<ctor>.prototype` store is not a head (2026-12-13)

The brief was to classify the 36 `group-interrupted` refusals over the v98/v99
construct builds by what interrupts the group (a computed key, a static
initializer, a private-name creation, a hoisted statement) and lift the largest
sound class. They were all one thing, and none was a real interruption. Every
one of them came from the derived-site link check (`site.derived` without both
`Object.setPrototypeOf` links), on a class that the same run had already
recovered (fixtures 33, 78, 80, 81, 88, 91, 93, 111, 332, 343: no
`setPrototypeOf` survives in any of them). The class-creation instruction
writes two registers, so two stores carry its origin: the constructor binding
(`r6 = _fn3`, the head) and the `r5 = r6.prototype` store after it, which the
rewrite keeps because later statements may read it. The matcher took any
simple store stamped with a class site as a candidate head. On the next
fixed-point round the real head was `class` and was skipped, so the prototype
store was read as a head and refused: `group-interrupted` for a derived site,
because its link pair had already been consumed. Now only the first store
stamped with a site counts as its head; later ones are skipped silently (R-C0).
That is sound, because a skipped candidate builds nothing. When the real head
is refused, it has already reported at the same offset. Over the v98/v99
construct builds (old fixtures; fixture 830 adds 8 heads, 4 of them
`extends`), `= class` heads stay at 118 and `extends` at 52. `group-interrupted`
drops from 36 to 0, and `no-members` stays at 22. Those 22 are real
refusals on classes that stay unrecovered, outside this item: for example,
fixture 67's static-only `Base`/`Super` stay `function` + `defineProperty`.
R-C3 has no measured site left in the construct corpus. Fixture
830-class-prototype-store-not-a-head, `tests/gate/passes/class-recover-prototype-head.test.ts`
(no class-recover refusal on 830, none `group-interrupted` on 33/78, T2 under
the Hermes VM with passes none and on).

## 12. Base classes: owner-picked private names, no `no-members` (2026-12-13, design)

**Status.** Design plus pure helpers (classbase-1213); wired by
classbase2-1213 (see "Wiring landed" at the end of this section). The 22 `no-members` refusals left by
section 11 are all base classes (fixtures 64, 67, 80, 81, 111, 201, 332, 342,
343). Two things keep them: the member scan stops too early on static-only
classes, and lifting the refusal for constructor-only base classes cost fixture
81 its `#x` fold (section 11).

**(a) The prototype-read residue.** When nothing keeps the prototype live,
hermesc gives the class-creation instruction one register for both
destinations (section 1.4). Since F24-3 the emitter keeps that prototype read
as a bare statement after the head: `let Base2 = Base; Base2.prototype;
Object.defineProperty(Base2, "make", {...});` (fixture 67, both classes;
fixture 890's `Tools`). The member scan breaks on any expression statement that
is not an install, so it never sees the statics after it, and the group
refuses `no-members`. The fix is for the scan to absorb (delete) a statement for
which `isPrototypeReadResidue(s, ctorAliases)` holds
(`src/passes/class-recover/residue.ts`): a non-computed `.prototype` read of a
register holding the constructor, with nothing else in the statement. This is
sound because a class constructor's `prototype` is an own, non-writable,
non-configurable data property, so the read runs no code and cannot throw.
Deleting it removes one `member-read` effect. The **checker obligation**: the
section 3.4 deletion list (`check.ts`, "not an install it owns") accepts a
deleted statement only if the same predicate holds over the group's constructor
aliases. Effect obligation 2 already drops the deleted statement's effects
through `g.deleted`. A residue outside the group span, such as fixture 67's
second `Base2.prototype;` after the `print`, stays where it is.

**(b) `no-members` lifted for base classes.** A base class whose group
installs nothing (`class A { constructor(a) {...} }`) is raised like section
11's derived one. The site's provenance (F24-2) and the constructor's `ctor`
role (R-C2) separate it from an ES5 look-alike. Obligation 1 (undo) and
obligation 4 (constructor identity) are unchanged. `no-members` remains
defined, but nothing should produce it. The acceptance metric is `no-members`
22 -> 0 over the v98/v99 construct builds; any survivor is named in the
integration report together with the refusal it moves to.

**(c) private-fields picks the owner.** `findClass` returns a class only when
the frame holds exactly one. Once (b) lands, 81's bare `A` sits beside `B`, and
`#x` would stop folding. A private name is lexically scoped to one class body.
hermesc creates it in the enclosing frame (`_e0_0 = __hbc_privName("#x")`,
section 1.7.3). Every member reads it through that env slot, and the owner's
constructor installs the field or brand (`__hbc_privAdd(this, <slot>, ...)`).
`ownerClassOfPrivateName(stmts, slot)` (`src/passes/private-fields/owner.ts`)
returns the owner, or one of these refusals:

* a single class in the frame is returned as-is. This is today's behaviour,
  and `foldOne` still applies every per-name refusal to it.
* otherwise the owner is the one **outermost** class (one not nested inside
  another class) whose subtree mentions the slot. Reads in nested closures
  count, because member bodies are nested functions. A class nested in the
  owner's member body does not compete with the owner.
* R-PF-O1 `no-class`: the frame has no class. R-PF-O2 `no-owner`: no
  outermost class mentions the slot. R-PF-O3 `ambiguous-owner`: two or more
  sibling classes do, a shape lexical scoping does not produce, so it is never
  guessed. R-PF-O4 `owner-without-install`: the owner's constructor never reads
  the slot. A static private name is the known case, installed on the
  constructor from the frame. It stays unfolded until it has its own measured
  shape.

Wiring: `foldOne` replaces `findClass(before)` with the owner for
`candidate.envName`. `methods.ts` picks the owner by the brand's slot.
Its post-fold lookup (`findClass(folded)!`) cannot find the class again by
slot, because the fold deleted every slot reference. Instead, `foldOne` should
hand back the class node it rebuilt. R-PF1 (the defining-frame escape) is
unchanged and still per name. In fixture 890, hermesc inlines `new Counter()`
into the frame (`__hbc_privAdd(create3, r4, 0)`), so `#n` keeps its
`__hbc_privName("#n")` shape while `Box`'s `#v` folds. The **checker
obligation** for private-fields is unchanged (`check.ts`): it verifies the class
the fold rebuilt, and that class is now the owner instead of the only class.

**Rejected.** Folding a private name into every class in the frame that mentions
it, or into the nearest class head before the creation store. The first breaks
lexical scoping. The second depends on statement order, which nothing guarantees: hermesc
hoists name creations and inlines constructions into the frame (fixture 890),
and no fixture measures the order as an invariant.

**Tests.** Pure: `tests/gate/passes/classbase-1213-helpers.test.ts`.
Acceptance (`todo` until classbase2-1213 wired it; live since):
`tests/gate/passes/class-recover-base.test.ts`. For fixture 67: `class Base`,
`static make(`, `class Super`, and no `Object.defineProperty(`. For fixture 81:
`class A {`, with `#x = 1;` / `this.#x` still folded. For the new fixture
890-base-classes-private-owner: all four classes raised, `static twice(`, Box's
`this.#v` folded, and `#n` refused by R-PF1. All three fixtures must also pass
T2 under the Hermes VM with passes none and on.

**Wiring landed (classbase2-1213).** `match.ts` deletes a residue its member
scan meets (12(a)); `check.ts` accepts that deletion only after the head, when
`isPrototypeReadResidue` holds over `{ctorName}` and no group statement since
the head wrote that register. The `no-members` refusal is gone (12(b)).
private-fields' `findClass` is removed. `foldOneClass` folds each name into
`ownerClassOfPrivateName`'s owner and returns the rebuilt class, which
`methods.ts` uses for the brand (12(c)). `methods.ts` picks its class as the
owner of the one brand candidate named after its owner, or the frame's only
class as before. Fixture 890 exposed two latent bugs, fixed here. First,
private-fields' checker judged `parses(after)` standalone, so any labelled-block
list holding `break L0` was refused; it now uses `parsesInContextOf`. Second,
`deriveEnclosingContext` collected labels from nested function and class-member
bodies, so a method's own `L0:` hid the frame's free `L0`. It now reads only
same-frame statements (`stmtLists`), tested in
`tests/gate/passes/classbase2-1213.test.ts`. Over the v98/v99 construct
builds, comparing before and after: `no-members` refusals 30 -> 0, which
includes fixtures 791, 792 and 890 added after the count of 22 above; `= class`
heads 154 -> 184; folded `#name` member declarations 48 -> 68; and
`__hbc_privName("` calls left 61 -> 41.

**hunt8-1214: a nameless class keeps the name "".** class-recover leaves the
class name `null` when the constructor's Hermes name is empty (or not an
identifier), and writes the group head as `rN = class ... {}`. An anonymous
class expression assigned to, or initialising, a plain identifier takes that
identifier as its `.name` (JS NamedEvaluation), so `(class extends B {}).name`
printed the register name (`r0_2`) instead of "". The printer
(`anonClassGuard`, src/emit/print.ts) writes such a value as
`(0, class ... {})`, which is not an anonymous function definition. Output is
byte-identical on the 106 v98/v99 class fixture outputs (none binds a nameless
class to an identifier). Test:
`tests/gate/decompile/hunt8-1214-anon-class-name.test.ts` (fixture
`1081-anon-class-name`, v98/v99; failed before with `derived "r0_2"`).

## Unraised constructors print as classes (fixture 1500, hub-hunt-1214)

A class constructor (header `prohibitInvoke: "call"`) that this rung does not
raise -- the head store was folded away (`return class {...}` straight out of
a function, `var A = class {}` stored straight to a global, a class called at
its creation site) -- used to print as a plain `function`, which has a
writable `prototype` and, called without `new`, runs its body instead of
throwing the VM's "Class constructor invoked without new". The emitter now
tags such a function node `classCtor`, the rungs that copy function nodes
keep the tag, and the printer prints a tagged expression as
`class N { constructor(...) {...} }` and a tagged declaration as
`var N = class { constructor(...) {...} };` -- the latter only when nothing
but declarations precedes it in its list, since a class is not hoisted.
## 13. Public field declarations: `public-fields` (2026-12-14)

hermesc compiles a base class's public field declarations into the
constructor's `NewObjectWithBufferAndParent`, which defines every field key in
declaration order on the new receiver (a constant's value, or a placeholder
that a later own store overwrites); `ctor-this` prints it as
`Object.defineProperties(this, Object.getOwnPropertyDescriptors({...}))`
(matched only through `seededDefineOf`, `src/passes/ast.ts`). Base-class field
declarations do the same before the constructor body runs, so the rung
(`src/passes/public-fields/`, after `ctor-this`/`inline-new`/`private-fields`,
before `fn-naming`) rewrites the seed into fields `k = c;` in seed order and
lifts the placeholder stores that open the constructor into initialisers while
each is: an own-store opcode (`PutOwnBySlotIdx*`/`PutOwnById*`/
`DefineOwnById*`/`PutNewOwnById*`, read through `originOf`+`opcodeAt`, so a
user `[[Set]]` `this.a = 2` is never lifted), strictly later in seed order,
closed over the constructor (`closedInitialiser`, shared with private-fields;
one adjacent single-use register may carry the value), free of evaluated
`this` and direct `eval` (a real initialiser runs when only earlier keys
exist; hermesc's runs when all do), and, for an anonymous function/class,
already named after the key in the bytecode (NamedEvaluation). The first
statement failing any of these ends the prefix; nothing after it moves. An
emptied parameterless constructor is dropped. Refusals: PF-K
(`constructor`/`__proto__` key), PF-M (conflicting or initialised instance
field), PF-V (non-constant seed value); derived classes and unseeded
constructors are silently not sites. The checker re-derives, requires an
unchanged class-definition effect sequence (instance initialisers are not
definition-time effects: `classDefinitionParts`), re-proves every new
initialiser closed and `this`-free on its own, compares the field keys to the
seed's, and requires no new free name and `parses`. Method-less base classes
(constructs 1801-1803, 1805, 1810) are not raised to `class` at all and stay
no-lift coverage; 1811-1816 are their method-bearing counterparts.

Review fixes (2026-12-14, reviews of public-fields-1214). The seed is
recognised only as the very statement `ctor-this`'s `seededDefine` built (a
brand, not its text): a user's own `Object.defineProperties(this,
Object.getOwnPropertyDescriptors({...}))` is two real calls and is never
lifted (construct 1817). Classes fold innermost first inside one post-order
rebuild, so a seeded class nested in a seeded class's method lifts both
(1817's `A`/`B`). M4 also sees identifier-keyed instance fields. The
checker re-proves closedness against the ORIGINAL constructor's params and
locals, per folded pair. `reachesThis` treats every nested `func` as opaque,
which is sound only while no arrow node reaches this rung: an arrow-recovering
rung must run after `public-fields`. `classDefinitionParts` lists every
computed key before any static field initialiser (evaluation order).

**Inert prefix (2026-12-14).** Between the seed and the first lifted store
the rung also skips an *inert register store*, `rN = v` / `let rN = v` with
`v` a literal, `undefined`, an unmarked `globalThis`, `this` (base classes
only, PF-D) or a register declared earlier in the body: it cannot throw or
run code, and every lifted initialiser is closed over constructor locals
(L3), so running the store after the initialisers is unobservable. An impure
store, a global or member read, or a register read before its declaration
still ends the prefix (`inertRegisterStore`, tests in public-fields.test.ts).

## 14. `single-use-inline` (stage B, before `public-fields`)

Design: single-use-register-inliner (C1-C5). In a class constructor's
top-level statement list, a store `rX = E` (or `let rX = E`) to an
uncaptured local (a register, or a name the constructor already got from
var-naming when it ran as its own function) whose value is read exactly once,
by a later statement's own expression, is folded into that read when: the
value is dead after the read on every edge (or the read statement overwrites
`rX`), never by exception-only liveness; every crossed statement is a
declaration or, for an impure `E`, a store of a literal / `undefined` /
declared local (for a pure `E`, R1a's pure rule); nothing observable is
evaluated before the read in its statement (`firstReadOrder`) and the read is
not under `&&`/`?:`/`?.`, `typeof` or `delete`; a member value read as a call
callee becomes `(0, o.m)`; `Reflect.apply` and method-read consumers are
refused. An init def still named later becomes `let rX;`, an init def whose
read overwrites `rX` merges into `let rX = V`. The checker re-derives, then
independently compares effect sequences (callee shapes normalised to
method/value), runs the liveness oracle, pins the method-call count and that
no nested statement list changed. Tests: `tests/gate/passes/single-use-inline*.test.ts`.

Review fixes (2026-12-21, constructs 1960-1965). B1: at an overwrite use
`rX = f(rX)` only the assigned value is substituted, never the target (a plain
def `rX = E` used to become `E = f(E)`); the checker now also requires, by a
walk independent of the substitution, that no name gains an identifier
occurrence or a store (`nameCounts`). B2: a value whose member/call spine has
an optional link (`a?.b`, `a?.b()`) is refused where the read is a chain base
(member object, unwrapped call/tag callee, `new` callee). B3: `rX = eval;
rX(s)` is refused (indirect eval would become direct). B5: a crossed `let z;`
refuses when `E` reads or writes `z`. B4: both the pure and the impure path
cross only inert stores (literal / `undefined` / declared local), so a crossed
`b + 1` can no longer swap its `valueOf` with `E`'s. Residual, the project-wide
`isPure` model: a `bin` operand that `firstReadOrder` evaluates before the read
(`(a + 1) + rX`) still converts before a moved `E`'s own `bin`.

**Findings row 14 (fixture 1813, 1970).** A class nested in an object literal
(`{ X: class X { constructor() { this.size = 3; } } }`) whose constructor this
rung does not raise reached the emitter as a plain `function X`: callable
without `new`, writable `prototype`, `[fn]` rather than `[class]` in the trace.
It was not a refusal specific to object literals; the branch simply predated the
emitter's classCtor fallback (fixture 1500, `ctorOnlyClass` in
`src/emit/print.ts`), which prints such a constructor as a constructor-only class
expression. Since that fallback was merged, 1813 and 1970 are trace-equivalent at
v98/v99. `tests/gate/passes/objlit-nested-class.test.ts` pins the trace detail,
not only the T2 verdict, because T2 reported PASS while the detail said the
traces diverged.

**Findings row 16 (fixtures 1950, 1971).** An R-C13 refusal leaves the
constructor a `classCtor` declaration, and its `.name` then comes only from
fn-naming's name-only form (`var _fn18 = {print: class {...}}.print`). On the
tree that also folds program-global reads (global-var-read), that rewrite was
abandoned for the whole function ("undoing the rewrite does not reproduce the
original source"), so every refused class printed as `var _fnN = class {...}`
and its `.name` became `_fnN` (1950: `ret print{}` vs `ret _fn18{}`). Three
causes, all fixed: the name-only checker's undo dropped `classCtor`;
`printProgram` printed a `classCtor` declaration in whatever form the previous
print left in the module's position flag (it now goes through `printBody`, and
the parse-check memo never replays such a declaration); and a name-only `var`
ahead of a `classCtor` declaration made the printer fall back to `function X`
(fixture 1970), although that initialiser runs no user code, so it now counts
as a declaration for the position rule. Recovering the class anonymously in a
name-giving position was not needed: the refused group's own fallback keeps
the name. `tests/gate/passes/class-name-fallback.test.ts` compares the rendered
traces record by record.

**NamedEvaluation with a non-identifier key (fixture 1975, 2026-12-21).** A
class that is the value of a property with a string or numeric key that is
not an identifier (`{ "a-b": class {...} }`, `{ 7: ... }`, `{ "x y": ... }`)
gets that key as its `.name` in the VM. The rung leaves `className` null for
such a name (it cannot print `class a-b {}`), and the printer used to write
the nameless `(0, class {...})`, whose `.name` is "". The group now carries
the raw name as `nameAs` (`nameAsOk`: non-empty, not an identifier, not a
Hermes `?`-internal name), and the printer writes the class
in fn-naming's name-only form, `{"a-b": class {...}}["a-b"]`, so the
property key names it (Hermes and node both). A probe of 24 positions x 5
value kinds (raised class, R-C13-refused class, constructor-only class,
function, arrow) at v98/v99 found no other `.name` difference: var/let/const
initialisers, identifier assignment, parenthesised value, identifier,
computed and symbol keys, default parameters, destructuring defaults and
class fields all name the value, and comma, conditional, `||`, member and
index assignment, return, argument and array-element positions do not. (v98
names no computed-key value, `{[k]: class {}}`, and v99 does; the decompile
follows the bytecode either way.) Test:
`tests/gate/passes/class-name-nonident.test.ts`.
