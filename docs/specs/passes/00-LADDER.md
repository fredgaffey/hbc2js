# The M5 pass ladder — architecture (D9, D12, D12a, D14, D20)

**Who reads this.** A spec author for a batch of rungs reads this page plus
the catalogue rows it names. An implementer of one rung reads
*only* `src/passes/README.md` and that rung's spec (D12a); this page tells the
spec author what the spec must say so that stays true. Nothing here is code;
where the framework must change before a rung can exist, §7 says so.

**Vocabulary.** A *rung* is one pass directory `src/passes/<name>/`. *Stage A*
rewrites the structurer's tree IR (`src/structure/ir.ts` `Stmt`); *stage B*
rewrites the emitter's JS AST (`src/emit/ast.ts` `Stmt`/`Expr`) after lowering
and before printing. A rung lives in exactly one stage (spec 07 §5.1).

**Baseline shape a rung starts from** (sampled: 02, 12, 17, 19, 23, 27):
`let r0…rN` frames; one statement per instruction (`r3 = "sum="; r3 = r3 + r9`);
`Reflect.apply(f, this, [args])` for every non-fast-path call;
`if (!("print" in r0)) throw new ReferenceError(...)` before each global read;
`_fnN` function names with the real name in a `// fn#N "name"` comment;
environment slots already named `_e<depth>_<slot>`; `__pc`/`__exc` scaffolding
inside every `try`; `finally` bodies duplicated per exit path; v≥97 generators
as `__hbc_makeGeneratorLowered(_fnK)` around a `__pc`-numbered state machine.

---

## 1. Rung inventory

Status: **done** = shipped; **spec'd** = batch assigned below; **hard** = §5
(spec + review). "Versions" is where the idiom exists; a rung matching
nothing at a version is fine, a rung matching *wrongly* at one is not — every
spec states the per-version shape it has read (catalogue confidence rule).

### 1.1 Stage A — tree IR (control flow)

| Rung | Catalogue row(s) | Fixtures | Versions | Recognises → emits | Status |
|---|---|---|---|---|---|
| `loop-cond` | 2, 3 | 02, 03, 11 | all | `loop{block c; if c break}` → `LoopForm` while/do-while annotation | done |
| `for-header` | 4 | 04, 11 | all | init block before + step at body tail → `LoopForm.init/step` | done |
| `finally-dedup` | 12 (+54) | 12, 13, 16, 54 | all | k copies of a finally body + synthesized catch-rethrow → one `finalizer` annotation, printed once as `finally { }` | **done (2026-09-05, spec 30)**; design B (annotation-only, §4.3 corrected below), `before: [loop-cond]`, and `try-shape` now declares `after: [finally-dedup]` |
| `yield-recovery` | 17 | 23–26 | 84, 94, 96 | `switch(generator-state)` resume dispatcher + `__state = k; return v` → `function*` with `yield` | batch 4; spec [`25-yield-async-recovery.md`](25-yield-async-recovery.md) — **stage B, not stage A** (§1.0), acyclic suspend graphs only (R-Y5). **Landed 2026-09-05** as a stage-B rung in the structure-recovery block (registry: after `object-literal`, before `jsx-recover`/`fn-naming`); recovers `23`'s `sequence`, `24`'s `g2`, `25`'s `inner` (P-32) and 1 of rn-template's 7 sites; R-Y4/R-Y5/R-Y6 refusals carry `docs/BUGS.md` rows |
| `gen-lowered` | 18 (ABI ✅ measured, T13) | 23–26 | ≥97 | `CreateGenerator` wrapper + `__pc` state machine → `function*` | **hard** §5.2 |
| `yield-loop` | R15 | 23, 26 | 84, 94, 96 | the CYCLIC form of the same idiom: a suspend graph with a BACK EDGE -> `while (true) { ... yield ... }` | spec [`29-yield-loop.md`](29-yield-loop.md); stage B, `after: [yield-recovery]`, `before: [async-recovery, fn-naming, reg-split, var-naming]`. **Landed 2026-09-05**; builds spec 25's F25-4 `restructureSegments` (`src/passes/restructure.ts`) and recovers `23`'s `counter` and `26`'s `naturals` at v84/v94/v96, closing spec 25's R-Y5. `26`'s `fibonacci` recovers since yield-1130 (R-Y9 scan through a leading labelled block, fixture 530), `24` R-Y4, `25`'s delegating groups R-Y6; since yield-1130's second pass (spec 25 section 11) also a yield in an `if` arm below the dispatcher (inside `try` too), a must-define R-Y9 and the `this`-coercion entry lead: every rn-template generator group recovers; since yield3-1130 (spec 25 section 12) a forced-return arm that runs a duplicated `finally` / for-of close becomes a return-guarded `finally` at its `yield` (`24`, `54`, `310`, `504`, `534` recover; R-Y4 0 on constructs) |
| `async-recovery` | 19 | 27, 28 | all | `spawnAsync(body)` around a recovered generator → `async function` + `await` | batch 4, `after: [yield-recovery, gen-lowered]`; spec [`25-yield-async-recovery.md`](25-yield-async-recovery.md) — **stage B** (P-24); refuses at ≥97 with R-A4 until `gen-lowered` lands. **Landed 2026-09-05**, registered `after: [expr-rebuild, global-access, call-shape, yield-recovery]` only -- `gen-lowered` cannot be named until it exists; recovers `27` and both of `28`'s async functions at 84/94/96. 2026-11-30 (spec §9): R-A1 `driver-name` only for a driver-shaped `d(F, this, arguments)` call, so rn-template's 13 spurious R-A1 refusals are R-A0; Babel `_asyncToGenerator` async (rn-template's 6 real sites) is out of this rung's idiom |
| `babel-async` | 19 | 580, 581 | 84, 94, 96 | `(0, _eE_S.default)(function* …)` with the slot proved to hold Babel's `asyncToGenerator` → `async function` + `await` | spec [`34-babel-async-helper.md`](34-babel-async-helper.md); stage B, `after: [yield-recovery, yield-loop]`, `before: [async-recovery, …renaming]`; reads the module-level `ModuleView.babelAsyncSlot`. **Landed 2026-11-30**: 1 rn-template site (others wait on yield-recovery) |
| `if-chain` | 1 | 01 | all | `else { if … }` → `else if`; `if (c) return; else {…}` → early return | done |
| `switch-raise` | 6, 7 (8 is ⛔: not until a fixture exists) | 09, 10, 52, 53 | all (opcode rename at 99) | jump-table `switch` node + `JStrictEqual` compare chain on one register → `switch` with fall-through | **done (S1, jump-table)**; S2 (compare chain) **done 2026-11-30** as the stage-B rung `switch-chain` (spec 10 §4a, F13 superseded; registry: after `async-recovery`, before `arguments-form`); fixture 540 raises 8/8; rn-template `switch` 15 -> 72, literal compare chains 79 -> 39 (links 534 -> 144) **2026-12-13**: the compare-chain form (`switch-chain`, spec 10 section 4a) keeps a live case-constant temp store and moves it into its arm, fixture 710 (spec 10). |
| `for-in` | 9 (✅ verified, v94+v99 — re-read done 2026-09-05, spec 21) | 05 | all | `GetPNameList` before a formed loop whose test is `GetNextPName`/`JmpUndefined` → `for (k in o)` | **done** (2026-09-05): registered in `src/passes/registry.ts`; `tests/gate/passes/for-in.test.ts` skip lifted unchanged, 10/10. Verified against the real Hermes VM (byte-for-byte at v84). The landing also fixed the stage-B AST traversal gap (`src/passes/ast.ts` and two rungs' own private duplicates in `reg-split`/`expr-rebuild`) that a first attempt found DIVERGENT — `docs/BUGS.md`'s 2026-09-05 row, now resolved. |
| `for-of` | 10 (✅ verified, v94+v99 — re-read done 2026-09-05, spec 21; v99 `Mov`-refreshes the `IteratorNext` source and the normal-close state register) | 06, 07 | all | `IteratorBegin` + `IteratorNext` loop + two `IteratorClose` sites → `for (v of it)` | **done** (2026-09-05): registered in `src/passes/registry.ts`; `tests/gate/passes/for-of.test.ts` skip lifted, assertions unchanged (the acceptance fixture's exit block stopped reading the binding register), 10/10. `06-for-of-array` and `07-for-of-iterable` both report 3 `for (… of …)` heads at all five versions with no residual iterator helper in 06, gate tier 555 PASS / 0 DIVERGENT. Three lowering shapes the spec had not transcribed were closed in the landing: the v84/v94/v96 **merge-point cleanup** (a `break`-carrying loop's two `try`s share one handler through a `labeled` wrapper — `IterForm.mergeLabel`), the v96/v98/v99 setup block that schedules constant loads *after* its `IteratorBegin`, and v99's `Mov`-aliased normal close. `docs/BUGS.md`'s `for-of-break-handler-shape` row is fixed. |
| `label-clean` | 5 (single-version; the rung is IR hygiene, row is evidence only) | 08, 11 | all | unused labels; `labeled{…; break L}` whose only use is the final break; `seq` of one | done (rung 7, re-enabled 2026-08-31 after infinite-loop fix) |
| `try-shape` | 11 | 12-16 | all | `try` whose handler never reads `catchRegister` → `catch {}`; `__pc` range guard provably always true when the handler runs → no guard printed | **done (2026-09-05, spec 22)**; `after: [finally-dedup]` declared 2026-09-05, when that rung landed (spec 30); annotation-only, not CF-preserving (§4.3 corrected below, spec 22 §6.1) |

Row 27 (obfuscated control-flow flattening) needs **no rung**: Hermes's own
front end collapses the dispatcher. The obfuscation rung that remains is
`string-array-decode` (stage B, §5.5).

### 1.2 Stage B — JS AST (expressions, names, sugar)

| Rung | Catalogue row(s) | Fixtures | Versions | Recognises → emits | Status |
|---|---|---|---|---|---|
| `expr-rebuild` | R1 (§7.2) | all | all | single-def/single-use register in one statement list → inlined expression; `let` only for values live across a boundary; `rX = rX` dropped | done; **2026-11-30**: a checker-rejected candidate is skipped instead of abandoning its whole list (spec 02 §9, `tools/passes/refusal-census.ts`; rn-template 1,404 abandoned lists -> 0) |
| `global-access` | R2 | 19, all | all | `r = globalThis; if (!("x" in r)) throw ReferenceError; r.x` → `x`; `hasOwnProperty(globalThis,"d") ‖ globalThis.d = undefined` → `var d` | done |
| `call-shape` | R3 (+ builtins table) | all | all | `Reflect.apply(f, undefined, [a])` → `f(a)`; `Reflect.apply(o.m, o, [a])` → `o.m(a)`; `Reflect.construct(C, [a])` → `new C(a)`; `functionPrototypeCall/Apply` helpers → `.call/.apply` | done; 2026-11-30 `call-shape-late` (R3k) reruns the same match/rewrite/check after `reg-split`, fixture `660-call-shape-late` |
| `fn-naming` | R4 | all | all | `_fnN` whose bytecode name is a valid, unshadowed identifier → that name; `_fnN` assigned once to `o.key`/`var k` → `key` | done **2026-12-13** (spec 05): conditions 4-5 are scope-exact (`renameHygiene`), so a name declared only in an unrelated nested scope no longer refuses; fixture 730 (`already-declared` refusals over the construct fixtures at v99: 104 -> 0). |
| `var-naming` | R5 | all | all | surviving `rN` → `v1…` by live range; params keep `aN` unless evidence names them; env slots `_eD_S` → names when §5.4 evidence exists | done (2026-08-31; 3.1% named / reg-split) |
| `reg-split` | R9 | 04, 02, 11, 14, 22 | all | a register with ≥2 disjoint live ranges (webs — reaching-defs over the structured AST; loop-carried values and try→catch flows stay one web) → one variable per range (`r0`, `r0_2`, …), so var-naming can name each independently | **default-on 2026-09-03** (`docs/specs/passes/19-reg-split.md`; unparks P-6), `after: [sugar rungs, jsx-recover]`, `before: [var-naming]` — D23's stage boundary resolved the P-11b jsx-recover interaction |
| `template-literal` | 21 | 43, 44 | all | `Reflect.apply(__hbc_HermesInternal.concat, c0, [s0, c1, …])` → template literal (never a `+` chain — row 21 corrected); `getTemplateObject` + tag call → tagged template | batch 3, **merged 2026-09-01** |
| `default-params` | 24 | 39, 51 | 94, 99 (measured); orphan functions at v99, i.e. a top-level `function` with no `CreateClosure` site, are out of reach of the framework's stage-B driver — follow-up, not a shape gap | prologue labeled block `L: { r = arguments[k]; if (r !== U) break L; …default…; break L; }` (not the if/else spec §2 described — corrected) → `(r = e)` | **merged 2026-09-02** |
| `destructure` | 22 (✅ verified, v94+v99) | 37, 38, 39 | all | one labeled block per array element (own `__hbc_iterBegin`/`__hbc_iterNext` + done flag; the commit may sit at the head of the *next* block) and per defaulted object property (`GetById` + `!== undefined` guard); plain properties are bare `GetById`s; object rest = **3-arg** `copyDataProperties`; array rest = inline append loop → `[rA, rB = d, , ...rR] = x` / `({ a: rA, ...rO } = x)` assignments (spec 16 §2; P-3/P-9 corrected — not straight-line, not an `Expr`) | **merged** (2026-09-02), `after: [default-params]`, `before: [var-naming]`; v1 scope: direct/staged-commit array elements + close block, object plain/defaulted/3-arg-rest properties — direct-commit per-element defaults and holes (all five versions, incl. the v98/v99 discarded-value hole block, destr-1130) matched; array rest after an element (§8.1) and HBC 98+ per-element defaults inside their abrupt-close `try` (§8.9, staged and prologue, destr-1213) matched; defaults sharing one merged handler, default + rest, nested compound elements and top-level sites stay refused (`pc-tracked-region`, spec 16 §8 Q1) |
| `spread-rest` | 23 (✅ verified, v94+v99) | 40, 41, 42 | all | `arraySpread` runs on a seed array; `new Array(0)` + `arraySpread` + `__hbc_b_apply` calls; `copyRestArgs(arguments, k)`; **2-arg** `copyDataProperties` runs → `[...x]`, `f(...x)`, `(...rest)`, `{...o}` (the 3-arg object form is `destructure`'s — spec 17 §0's ownership table) | **merged** (2026-09-02), `after: [expr-rebuild, global-access, call-shape, destructure]`, `before: [var-naming]`; recovers all S1/S2/S4 sites at all 5 versions; S3 (rest param) misses orphaned functions at v98/v99 (`docs/BUGS.md`, shared root cause with `default-params`) **2026-12-13** (spec 17 section 10): S3 (`copyRestArgs` to a rest parameter) now covers every function a statement owns, and a second registration `spread-rest-class` runs it on class methods right after `class-recover` (dropping the then-redundant `"use strict"`); fixtures 810 (v98/v99), 811 (all versions). |
| `optional-chain` | 25 (✅ verified, v94+v99) | 48 | v94 fully; v99 partial (docs/BUGS.md) | labeled-block run, one loose-`Eq`-null guard per link: `rRes = undefined; if (rX == N) break L; rT = rX.prop; …` with `Reflect.apply(rM, rBase, …)` for `?.`; separate `!=` block for `??` → `x?.y?.`, `x ?? d` (spec 18 §2; P-3 corrected — no `cond` survives to stage B) | **landed** (2026-09-02): v94 fully recovers all `?.`/`??` sites in `48` (0 residual null guards); v99 misses chains whose own base guard is elided by the compiler once a sibling chain already proved it non-null (docs/BUGS.md row) |
| `logical-assign` | 26 (⛔ — fixture first) | none yet | all | branch-around-store → `a ??= b` etc. | unscheduled |
| `arguments-form` | `R10` (row 16 is the lowering provenance; `✅ single-version` fails PL-06) | 42, 49 | all | `__hbc_arguments` reads where no param slot aliases → `arguments` | **merged** (2026-09-05, `src/passes/arguments-form/`), spec `docs/specs/passes/23-arguments-form-literal-forms.md` |
| `literal-forms` | 29 (regex), 30 (`TypeOfIs` mask) — both added by spec 23 | 45, 47, 55 (46 is a no-op, see the spec) | all | `new RegExp("…","g")` from a regex-table literal → `/…/g`; `TypeOfIs` mask expansion → `typeof x !== "…"` / `typeof x === "object"`; **BigInt is already `123n` at M4** | **merged** (2026-09-05, `src/passes/literal-forms/`), spec `docs/specs/passes/23-arguments-form-literal-forms.md` |
| `try-clean` | 11, 12 | 12–16 | all | `__pc =` stores and `__exc` copies no handler reads → removed; `__pc = -1` frame → removed | **done (2026-09-05, spec 22)**, `after: [expr-rebuild]`; stage-A `try-shape` first |
| `class-recover` | 20 (✅ verified, v98+v99 — upgraded by spec 24) | 32–36 | **98 and 99** (layout E; ≤96 `hermesc` has no class lowering at all) | `CreateBaseClass/DerivedClass` + `Constructor<>`/`NCFunction<>` + `<instance_members_initializer>` → `class` | batch 4, spec `docs/specs/passes/24-class-recover.md`; `after: [expr-rebuild, global-access, call-shape, object-literal]`, `before: [fn-naming, reg-split, var-naming]` (D23 against this row's old `after: [fn-naming]`, **ruled for D23 and corrected here 2026-09-05**); checker class: **class-shape** (§4.3, P-23 ruled), not expression-only. Landed 2026-09-05 for sub-form C2 (the derived form); C1/C3/C4 refuse on F24-5 **2026-12-13**: a derived class defined in a helper function is pinned by fixture 82 (spec 24 section 10), and the no-members lift now applies to derived sites (spec 24 section 11, fixture 830). |
| `super-call` | R14 (readability row -- it recognises the emitter's own lowering of `CreateThisForSuper`/`CallWithNewTarget`/`SelectObject`/`ThrowIfThisInitialized` inside a constructor `class-recover` has already raised) | 33 | **98 and 99**, same gate as `class-recover` | a derived constructor's `rC = Reflect.construct(Object.getPrototypeOf(<the class's own env slot>), [args], new.target)` + the dead `"super called twice"` guard -> `super(args);`, with the stand-in register becoming the literal `this` | **landed 2026-09-05**, spec `docs/specs/passes/28-super-call.md`, `src/passes/super-call/`; `after: [class-recover]`, `before: [ctor-this, private-fields, fn-naming, reg-split, var-naming]`. Sound because ES2024 13.3.7.1 defines SuperCall as exactly `Construct(activeFunction.[[GetPrototypeOf]], args, newTarget)` followed by binding the result to `this`. R-SC1 (the superclass must be the class's own binding) is proved from the ENCLOSING body's `_eD_S = <class>` store, written exactly once anywhere -- the one fact a constructor-local matcher cannot see, and the reason this rung reads the whole function body rather than one class node. `ctor-this` needs no change: its R-CT1 keys on `superClass !== null`, still true afterwards, and a derived constructor never contains the `new.target.prototype` allocation R12 folds. Checker: independent re-derivation, an **unchanged** class-definition effect sequence, no new free name, `parses` (which is also what proves the `super(...)` landed in a derived constructor). This is R-CT1's answer: 304 of react-navigation's 448 recovered constructors are this shape. Spread super calls (`super(...args)`, `super(...arguments)`, `super(x, ...rest)`; the `applyWithNewTarget` lowering, R-SC7) folded 2026-12-13, spec section 11, fixture 740. |
| `ctor-this` | R12 (readability row -- it recognises the emitter's own `NewObjectWithParent` lowering inside a constructor `class-recover` has already raised, not a Hermes idiom of its own) | 34, 35, 36 (32 refuses R-CT2, 33 refuses R-CT1) | **98 and 99**, same gate as `class-recover` | a base-class constructor's `rN = new.target.prototype; rM = Object.create(rN === null ? null : typeof rN === "object" || typeof rN === "function" ? rN : Object.prototype); ... return rM;` stand-in receiver -> the literal `this` | **landed 2026-09-05**, spec `docs/specs/passes/26-ctor-this.md`, `src/passes/ctor-this/`; `after: [class-recover]`, `before: [private-fields, fn-naming, reg-split, var-naming]`. Sound because a BASE class's `[[Construct]]` binds `this` to exactly `OrdinaryCreateFromConstructor(new.target)` before the body runs, so the allocated register and `this` are the same object on every path; a derived class is refused outright (R-CT1), its `this` comes from `super`. Checker: independent re-derivation, an **unchanged** class-definition effect sequence (everything it touches is inside a method body, which `effectSequence` does not evaluate), no new free name, `parses`. This is the rung that finally lets `private-fields` fire on a real fixture. |
| `private-fields` | 20 (same row as `class-recover` -- a different opcode family within it, see LOWERING-CATALOGUE.md) | 35 | **98 and 99**, same gate as `class-recover` | `CreatePrivateName`/`AddOwnPrivateBySym`/`Get`/`PutOwnPrivateBySym`/`PrivateIsIn` (lowered by `src/emit/lower.ts`'s "private names" block to `Symbol(...)` + computed-member/`Object.defineProperty`/`hasOwnProperty.call`) → real `#name` field declarations, `obj.#name` reads/writes, `#name in obj` | **merged 2026-09-05; fires for real on fixture 35 since `ctor-this` landed the same day** (docs/BUGS.md 2026-09-01 "class private fields"), `src/passes/private-fields/`; `after: [class-recover, ctor-this]`, `before: [fn-naming, reg-split, var-naming]` -- same ordering reason as `class-recover` (P-21/D23: it also follows register identity through the install's key argument). One private name at a time: refuses (leaves the `Symbol`/computed-member shape untouched) whenever any reference to that name is not one of the four recognised shapes, independently per name. Checker: independent re-derivation (`foldAll(before)` recomputed and compared to `after`), plus no new free name and `parses(after)` -- the same two of class-recover's four obligations that still apply once `effectSequence` is unnecessary (a private-name declare-and-initialise *is* a field declaration's own semantics, not a third form to diff against). **`isThisArg`**: an install is only ever recognised when its own target resolves to literal `this` -- native private fields can only be added to the object a class's own `[[Construct]]` actually brands, and every constructor this codebase decompiled *before `ctor-this`* instead built and returned a separate `Object.create(new.target.prototype)` stand-in, never touching `this` (T2 equivalence, tests/gate/decompile/equivalence.test.ts, caught the unguarded version writing `#balance` onto that stand-in and throwing at construction). The guard is unchanged; what changed is its input. `ctor-this` (R12) proves the stand-in IS the receiver in a base class and substitutes `this`, so fixture 35 now folds `#balance`/`#history` into real field declarations and `this.#balance` accesses, proven end to end by T2 at v99. The private *method* `#record` and the `PrivateIsIn` brand check still do not fold (no recognised shape for either), and are left as the `Symbol`-keyed lowering. |
| `jsx-recover` | D20, R6 | 59, bundles | all | `React.createElement(T, p, …c)` / `jsx(T, {…children})` trees → JSX (opt-in `--jsx`; spilled callee/type/config registers resolved and absorbed per spec 08 implementation notes) | **merged 2026-09-01**, opt-in; §5.3; **reordered 2026-09-03 (D23)** to last-of-structure-recovery (was last overall), before the renaming block |
| `string-array-decode` | R7 (needs row) | `.obf` variants | all | obfuscator string-array accessor `_0x…(i)` → the literal | **hard** §5.5 |
| `iife-reconstruct` | R13 | 75, bundles | 98, 99 (84/94/96 do not inline these IIFEs) | a function owning several SIBLING environments (`hermesc -O` inlined an IIFE but kept the callee's environment) -> each environment's contiguous statement range wrapped back as `(function { ... });` | **landed 2026-09-05**, and **not a rung**: it is an emit-side placement step, `src/emit/iife-reconstruct.ts`, spec [`27-iife-reconstruct.md`](27-iife-reconstruct.md) SS3 (it needs the env graph's parent relation and `closureCreationSites`, neither of which reaches `src/passes`). Listed here so the ladder stays the single inventory. |
| `closure-naming` | R5 cross-function part | 860, 910-912, 970, 1021, 22 | all (v98/v99 inline most single-closure slots away) | an env slot holding one named closure, stored once at the top of its owner -> that closure's own name in every function touching the slot | **v1 landed 2026-12-13, v2 (escape rule, try/labeled stores, register-alias stores), v3 (function-expression store) and the section 7 slot-order rule 2026-12-13; R-CN7 2026-12-14**, spec [`38-closure-naming.md`](38-closure-naming.md), `src/passes/closure-naming/` + the module half `src/analysis/closure-slots.ts` (`ModuleView.closureSlotNames`); `after: [fn-naming, web-dead-store]`, `before: [var-naming]`. Slots without a once-stored named closure keep `_eD_S` |

Not rungs: `29-promise-chaining`, `31-microtask-ordering`, `50-this-binding`
(no idiom); `30-async-generator` (uncompilable); `21-iife-closures` (module
wrapper `_fn0.call(globalThis)` is the emitter's, not a lowering).

**Registered passes.** The registered set, its run order and each rung's reason are `src/passes/ladder.ts` (one entry per rung: `why`, `spec`, `after`/`before`, version `gate`, `optIn`); `tests/gate/passes/pass-order.expected` is its generated flat rendering (`UPDATE_PASS_ORDER=1`, checked by `tests/gate/passes/pass-order.test.ts`, which also checks every declared constraint, every name, every gate against its rung's fixtures, and reports the adjacent pairs no constraint pins, `tests/gate/passes/ladder-free-pairs.json`); `hbc2js --list-passes` prints the live list. No count or order is restated here. The 31-rung table above is the original inventory; passes added since that have no row above (alphabetical, one per line, so concurrent adds merge; `pass-order.test.ts` fails if a registered pass is named nowhere in this doc):

- `array-literal` (spec 31)
- `call-shape-late` (spec 04 §4 R3k)
- `closure-inline` (spec 32, R17)
- `closure-naming` (spec 38, v1 and v2, 2026-12-13)
- `fcall-diamond` (spec 04 §10)
- `global-var-read` (spec 03 §9)
- `globalthis-dead-store`
- `hermes-internal-dead-store` (spec 14 §9, R18)
- `inline-new` (spec 24 §9)
- `label-clean-late` (spec 06 §9)
- `method-read` (spec 05 §7.4)
- `object-literal-arg` (spec 20 §9)
- `public-fields` (spec 24 §13)
- `single-use-inline` (spec 24 §14)
- `spread-rest-class` (spec 17 §10, the class-method run of `spread-rest`)
- `switch-chain` (spec 10 §4a)
- `try-tail` (spec 22 §8)
- `value-join` (spec 33)
- `web-dead-store` (spec 35, R19)

Still unshipped: `gen-lowered`, `string-array-decode` (§5 hard rows; the `unregistered` lines of the expected file); the ordering diagram below names them as planned positions only.

### Registered order (source: `src/passes/ladder.ts`; generated flat view: `tests/gate/passes/pass-order.expected`)

The order is `tests/gate/passes/pass-order.expected` (see above); not restated here. Adding a pass: its directory, one `src/passes/ladder.ts` entry, then regenerate that file with `UPDATE_PASS_ORDER=1`.

Note the diagram below predates this order: `fn-naming` is registered after `jsx-recover`/`object-literal-arg` (not directly after `class-recover`), and `try-shape` is stage A, not a child of `finally-dedup` only.

---

## 2. Ordering and dependencies

```
stage A                                        stage B
yield-recovery ─┐                              expr-rebuild ── string-array-decode
gen-lowered ────┼─► finally-dedup ─► loop-cond ─► for-header      │
                │        │             ├─► for-in                 ├─► global-access ─► call-shape ─┬─► spread-rest
                │        │             ├─► for-of                 │                                ├─► optional-chain
                │        │             ├─► switch-raise           ├─► class-recover ─► fn-naming   │
                │        │             └─► if-chain               ├─► template-literal             │
                │        └─► try-shape                            ├─► default-params ─► destructure│
                └────────────────► async-recovery                 ├─► try-clean                    │
                            (all) ─► label-clean                  ├─► arguments-form, literal-forms│
                                                                  └─► (all above) ─► jsx-recover ──┘
                                             D23 stage boundary: structure-recovery (above) ─► renaming: fn-naming ─► reg-split ─► var-naming/closure-naming
```

Rationale, one line each (a spec must repeat the ones that bind its rung):

* **Generator rungs first in stage A** (spec 07 §5.2): every later matcher
  assumes ordinary control flow; the resume dispatcher is not a loop.
* **`finally-dedup` before `loop-cond`**: fixture 16's duplicated finally
  bodies contain `break`/`continue` that the tail-guard matcher would otherwise
  read as loop exits; dedup changes block counts loop rungs key on.
  (`loop-cond` already ships, so `finally-dedup` declares `before: ["loop-cond"]`.)
* **`loop-cond` before `for-in`/`for-of`/`switch-raise`/`if-chain`**: they
  annotate or nest inside a *formed* loop; a compare-chain switch inside an
  unformed loop looks like a dispatcher.
* **`label-clean` last in stage A**: every other rung removes label uses.
* **`expr-rebuild` first in stage B** (enforced by `enabledPasses` injection,
  PL-11): no syntactic matcher can see through one-instruction-per-statement.
* **`string-array-decode` immediately after `expr-rebuild`**: decoded keys turn
  `o["m"]` into `o.m` so `call-shape` and `fn-naming` see real names.
* **`global-access` before `call-shape`**: `Reflect.apply(r0.print, r2, …)`
  with `r2 = undefined` must become `print(…)`, not `globalThis.print(…)`.
* **`call-shape` before `spread-rest`/`optional-chain`**: spread call args and
  optional calls are shapes *of* a call, not of `Reflect.apply`.
* **`default-params` before `destructure`**: destructuring defaults reuse the
  `=== undefined` idiom (rows 22/24 share one matcher).
* **Naming after everything that deletes registers**: naming a temporary that
  a later rung would have folded wastes a name and blocks the fold
  (`var-naming` is fixed-point-safe but not free).
* **`reg-split` immediately before `var-naming`** (spec 19): splitting a
  reused register's disjoint live ranges into separate variables is what
  lifts var-naming past its §4.1 reuse gate (P-6); it must see the final
  register population, so it runs after every rung that folds or absorbs
  registers.
* **D23 stage boundary — structure-recovery before renaming**
  (`docs/DECISIONS.md` D23): every structure-recovery rung (`expr-rebuild` …
  `optional-chain`, `jsx-recover`) is registered before every pure-renaming
  rung (`fn-naming`, `reg-split`, `var-naming`). `jsx-recover` is therefore
  **last of the structure-recovery block, not last overall**: it wants
  `React.createElement`/`jsx` as calls with named callees and folded props,
  which every earlier structure rung supplies, but it must run *before*
  `reg-split` renames the registers its call-shape matcher keys off
  (`docs/BUGS.md`'s 2026-09-02 P-11b row — reg-split's per-store renaming
  broke jsx-recover's matcher when reg-split ran first). This is also why
  `reg-split` is safe **default-on** (not opt-in): it no longer runs before
  any structure-recovery rung.

### Batches (five rungs each; each batch is one spec task)

| Batch | Rungs | Why this batch |
|---|---|---|
| 1 | `expr-rebuild`, `global-access`, `call-shape`, `fn-naming`, `label-clean` | M4 review's order 1–3: largest readability and round-trip win; erases 30/40 fuzz divergences; needs the stage-B driver (§7.1) — batch 1 *includes* that framework work |
| 2 | `if-chain`, `switch-raise`, `for-in`, `for-of`, `var-naming` | finishes control flow on already-✅ rows (for-in/for-of re-read at v99 and spec'd in `docs/specs/passes/21-for-in-for-of.md`); naming makes batch-1 output reviewable |
| 3 | `template-literal`, `default-params`, `destructure`, `spread-rest`, `optional-chain` | expression sugar, all single-version rows → each spec starts with the second-version read |
| 4 | `yield-recovery`, `async-recovery`, `class-recover`, `try-shape` + `try-clean`, `arguments-form` + `literal-forms` | D9 v1→v2 for ≤96; classes at 99 |
| Hard | `finally-dedup`, `gen-lowered`, `jsx-recover`, `closure-naming`, `string-array-decode` | §5 |

---

## 3. IR ownership

### 3.1 Stage A (`src/structure/ir.ts`)

| Rung | May match/rewrite | Must not touch |
|---|---|---|
| `loop-cond`, `for-header` | `loop` (annotation only), the guard `if`, `break`/`continue` to its label | `try`, `switch`, `block` contents |
| `finally-dedup` | `try`, `seq`, `block` (removing declared duplicates), `return`/`throw` leaves inside the region | `loop` internals, `setState` |
| ~~`yield-recovery`~~, `gen-lowered` | `switch` with `generator-state`/`dispatch` scrutinee, `setState`, `return` | `try` regions other than the generator's own — **`yield-recovery` is stage B (P-24) and this stage-A ownership row does not apply to it**; its stage-B ownership is one *generator group* per enclosing body (spec 25 §3.2). `gen-lowered`'s own spec re-reads this row. |
| `if-chain` | `if`, `seq`, `return` | `loop`, `try` |
| `switch-raise` | `switch` (jump-table), `if` chains on one register, `break` to the raised label | `loop` annotations **2026-12-13**: the compare-chain form (`switch-chain`, spec 10 section 4a) keeps a live case-constant temp store and moves it into its arm, fixture 710 (spec 10). |
| `for-in`, `for-of` | `loop.form` (extends `LoopForm` with an `iter` variant, §7.3), the preceding `block`, the `try`+handler that holds abrupt `IteratorClose` | anything outside `[pred-block, loop, close-handler]` |
| `try-shape` | `try.catchRegister`, handler prologue `block` | body |
| `label-clean` | `labeled`, `seq`, `break` | leaf blocks |

Every stage-A node not listed for a rung is opaque to it: pattern through it
with `children`/`postOrder`, never rebuild it. `setState` and `unreachable`
are never rewritten by any rung except the generator rungs.

### 3.2 Stage B (`src/emit/ast.ts`)

| Rung | May match/rewrite | Must not touch |
|---|---|---|
| `expr-rebuild` | `let`/`init` of `rN`, `expr`/`assign` statements, any `Expr` containing `ident rN` | statement order; `try`/loops as structure; `__pc`/`__exc` (they are ordered effects) |
| `global-access` | `if (!("x" in r)) throw`, `ident globalThis`, `member` on it, the `hasOwnProperty`/`= undefined` pair | any other `throw` |
| `call-shape` | `call` whose callee is `Reflect.apply`/`Reflect.construct`/`__hbc_b_functionPrototype*` | callee expressions with side effects (refuse) |
| `fn-naming`, `var-naming`, `closure-naming` | `ident` names, `func.name`, `init.name`, `func.params` | everything else (pure alpha-renaming) |
| sugar rungs (`template-literal`, `default-params`, `destructure`, `spread-rest`, `optional-chain`, `literal-forms`) | the `Expr` sub-tree of one statement, **or a run of sibling statements/labeled blocks in one statement list** (P-3/P-8: the measured batch-3 idioms arrive as labeled-block runs with tail `break`s, not as expressions) | statements outside the captured run |
| `class-recover` | `func`, `assign` to `.prototype`, helper calls named in row 20 | bodies of the methods **2026-12-13**: a derived class defined in a helper function is pinned by fixture 82 (spec 24 section 10), and the no-members lift now applies to derived sites (spec 24 section 11, fixture 830). |
| `try-clean` | `try`, `assign`/`init` of `__pc`/`__exc` | anything the handler still reads |
| `jsx-recover` | `call` trees rooted at a proven React callee | non-React calls |

**Resumable bodies (2026-11-10, `Pass.sameFrame`).** At v84/94/96 a
generator or `async function` body is emitted as `return function (__sent,
__isReturn, __isThrow) { switch (__state) ... }`, a `func` marked
`sameFrame`: not a second Hermes function but this frame's own body,
re-entered at its top on every resume with whatever registers the previous
resume left. `stmtLists` skips it by default; a stage-B rung that sets
`sameFrame: true` is also handed the lists inside it (`stmtLists(body, {
sameFrame: true })`, `spliceList` splices through it), with `ctx.fnBody`
still the whole enclosing function. Opting in is an audit claim: every
whole-function helper the rung uses must (1) see writes inside the closure
as writes of this frame (`identUses`/`defUse` already do) and (2) treat the
closure body as the outermost loop body whose entry has unknown register
state, so a chronological "earlier in the text" fact never crosses a
resume. Opted in: `global-access` (store/prefix walks see the closure, it is
condition 5's outermost loop, and condition 6 refuses a guard with no
`globalThis` store earlier in the same resume -- the cross-resume reuse
Hermes emits for every later resume stays guarded on purpose),
`call-shape` (R3h's every-write proof counts closure writes; "every write is
`undefined`" is order-free), `object-literal` (list-local proofs only), and
`globalthis-dead-store` (whole-body rung; its analysis walks the closure
and the end of a closure list is "unknown", never dead). Not opted in, so
still blind there: `expr-rebuild` (its live-in carry assumes one entry),
the sugar rungs, and the renamers; `yield-recovery`/`yield-loop`/
`async-recovery` consume the closure from the parent function as before and
are unaffected by what ran inside it (fixture 370; 310 keeps 3 of its 6
guards, all cross-resume).

### 3.3 Invariants every rung preserves (in addition to PL-01…PL-11)

* **D14**: the rewrite prints what the bytecode does — one shared `let` per
  loop, no TDZ at 94/99, unmapped `arguments`. A rung that would need Node's
  semantics to be right (e.g. per-iteration `let`) refuses.
* **Isomorphism**: stage A rewrites pass spec 04 §5's whole-function
  round-trip after splicing; annotation-only rewrites satisfy `sameShape`.
* **No cross-pass state**: a rung communicates only through the tree
  (annotations such as `LoopForm`) and `ctx.applied` (ordering assertions
  only, never data). No module-level mutable state; no memo across sites.
* **No cross-function reach** from `match`/`rewrite` except through a
  read-only `ctx.module` view (§7.4) — and only the naming rungs use it.
* **Refuse generously**: an unexpected shape returns `null`; `check` restates
  every assumption `rewrite` made. Abandonment is a metric, not a failure.
* **Idempotent and deterministic** (PL-08, PL-10): a second run rewrites
  nothing; site iteration order is post-order, never a `Map` of object keys.

---

## 4. Shared helpers and the `check` taxonomy

### 4.1 Add to `src/passes/tree.ts` (stage A)

| Helper | Signature | Purpose |
|---|---|---|
| `items` | `(s: Stmt) => readonly Stmt[]` | `seq` flattening; both shipped rungs private-define it |
| `isBreakTo` / `isContinueTo` | `(s: Stmt, L: LabelId) => boolean` | replaces the private `isJump` |
| `precedingSibling` | `(ctx, node) => Stmt \| null` | the `parentOf` dance in `for-header/check.ts` |
| `lastInstruction` | `(fn, block) => Instruction \| null` | terminator access without `instructionsOf(...).at(-1)!` |
| `isSideEffectFree` | `(insns: readonly Instruction[]) => boolean` | loads, moves, compares, const only — the `while-cond` header rule |
| `registerLiveAfter` | `(fn, block, index, reg) => boolean` | for-header/for-of liveness; one conservative implementation |
| `constantAt` | `(fn, block, index, reg) => number \| string \| boolean \| null \| undefined` | generalises `valueAtLoopEntry`'s walk |
| `duplicatedBlocks` | `(fn) => Map<BlockId, Stmt[]>` | structurer-duplicated blocks by original id (finally-dedup, `check` declared-duplicate accounting) |
| `regionBlocks` | `(fn, region) => { body: BlockId[]; handler: BlockId[] }` | try-region membership from `AugmentedCfg` |
| `sameCode` | `(fn, a: BlockId, b: BlockId, opts?: { modRegisters: boolean }) => boolean` | instruction-sequence equality modulo register numbering (finally-dedup, switch-raise arm merging) |
| `blocksMultiset` | `(node: Stmt) => Map<BlockId, number>` | the CF-preserving check with declared duplicates |

### 4.2 New `src/passes/ast.ts` (stage B framework; may import `src/emit/ast.ts`)

| Helper | Signature | Purpose |
|---|---|---|
| `walk` / `mapExpr` / `mapStmts` | visitor + rebuilding maps over `Stmt`/`Expr` | every stage-B rung |
| `identUses` | `(stmts, name) => { reads: number; writes: number; nested: number }` | `nested` = uses inside inner `func` (closure capture) |
| `defUse` | `(stmts) => Map<name, { def: index; uses: index[] }>` for `rN` | expr-rebuild, var-naming |
| `isPure` | `(e: Expr) => boolean` | literals, local idents, arithmetic on pure; **not** `member` (getters), not `call` |
| `isHelperCall` | `(e, name: string) => e is CallExpr` | `__hbc_b_*` recognition by name, never by position |
| `effectSequence` | `(stmts) => Effect[]` | §4.3's expression-only check |
| `freeNames` | `(stmts) => Set<string>` | alpha-renaming safety |
| `parses` | `(stmts) => boolean` | `new vm.Script(printProgram(...))` in try/catch — the cheap "still JS" guard |

### 4.3 `check` taxonomy — say which one your rung uses

| Class | Rungs | Obligation |
|---|---|---|
| **CF-preserving (stage A)** | switch-raise, if-chain, yield/gen, label-clean | `blocksMultiset(before)` = `blocksMultiset(after)` minus the duplicates the rung *declares* it removed; every `break`/`continue` label in `after` resolves; then the driver's whole-function round-trip |
| **Annotation-only (stage A)** | loop-cond, for-header, for-in, for-of, try-shape, finally-dedup | `sameShape(before, after)` + the semantic predicate the annotation asserts (`firstTestHolds`, liveness of the step register, the iterator register is not read after `IteratorClose`) |
| **Expression-only (stage B)** | expr-rebuild, call-shape, global-access, sugar rungs, try-clean, jsx | `effectSequence(before)` deep-equals `effectSequence(after)`; `parses(after)`; no `rN` read before its def was introduced. An *effect* is, in order: `call`/`new` (callee + arg count), `member` write, `delete`, `throw`, `return`, `assign` to a name with `nested > 0` or non-`rN`, and any `member` **read** (getters are effects). Pure operations may move; nothing else may. This is O(n) over the statement list — no round-trip, no CFG. |
| **Class-shape (stage B)** | class-recover | The rung deletes call effects (every owned `Object.defineProperty`, both `Object.setPrototypeOf`) and *moves* function declarations, so expression-only is not available to it (P-23, ruled 2026-09-05; spec 22 §6.1 handled the same mismatch for `try-shape`). Obligation, per `docs/specs/passes/24-class-recover.md` §3.4: (1) **undo** — rebuild `after` from a *re-derived* group and require it to equal the writer's output; (2) **effects modulo the declared deletions** — `effectSequence(after)` equals `before`'s with exactly the declared statement indices dropped, and every dropped statement is an owned `Object.defineProperty`/`Object.setPrototypeOf`, a moved declaration, or the register store that fed one; (3) `freeNames(after)` ⊆ `freeNames(before)`, every moved declaration's name absent from `after`, `parses(after)`; (4) **constructor identity** — the class's constructor is the function index the class-creation instruction named and `functionMeta(idx).role === "ctor"`. |
| **Alpha-renaming (stage B)** | fn-naming, var-naming, closure-naming | `freeNames` unchanged after renaming back; the new name is not in `freeNames` of any enclosing or nested `func`; printing `before` and `after` with the rename undone is byte-identical |

`global-access` additionally asserts the dropped guard's name equals the
member read that follows it (the `in` check and the read are one effect).

---

## 5. Hard rungs (spec + review)

Each: why hard / correctness fallback / evidence required before speccing.

### 5.1 `finally-dedup`
*Hard:* the structurer emits k copies (normal exit, each `return`, the
synthesized catch-rethrow guarded by a `__pc` range) that differ in scratch
registers and in what follows them; the tree IR has **no finalizer node**, so
merging cannot pass `checkIsomorphic` as it stands — it needs `try.finalizer`
in `ir.ts` plus verifier support (spec 04 change, not a pass). Fixture 16's
`break`/`continue` inside finally drop the pending exception — JS `finally`
does the same, so the rewrite is legal, but the copies are not `sameCode`
(one ends in `Throw r`, one falls through).
*Fallback:* copies stay; `try-clean` still removes dead `__pc` stores.
*Evidence:* **measured 2026-09-05, see [`30-finally-dedup.md`](30-finally-dedup.md)
section 8** -- and it corrected this row: `duplicatedBlocks` is the
structurer's record of its own node splitting and is **0 at every finalizer
site**, so the copy count has to come from a rethrow-handler detector instead
(rn-template 16 sites, rn-template `noopt` 33, react-navigation 502; rows 12
and 54 re-read at 84/94/96/98/99, with the per-copy terminator table). A copy
is an instruction *range* inside a block, not a subtree, so the `finalizer`
merge is not a subtree merge; spec 30 sections 3 and 5 cost both designs.

*Landed 2026-09-05 (design B, annotation-only)*: `try` carries a
`FinallyForm` (`src/structure/ir.ts`), `src/emit/function.ts` prints the
handler-side range once as `finally { }` and suppresses the other copies
where they sit, and no block moves -- so this row is **annotation-only**, not
CF-preserving, and section 4.3 above is corrected. Two things the spec did not
predict, both measured while landing it: the v96 copies ARE opcode-identical
(the bijection has to be rebound at each definition, and one leading `Mov`
has to be retained because it also defines the exit's value -- refusal R-FD8),
and fixture 54's `nested` folds its outer `finally` soundly (only
`applyWithGuard` is the R-FD3 equal-range case), which spec 30 section 10 had
said would not happen.

### 5.2 `gen-lowered` (D9 v2, v≥97)
*Hard:* the resume ABI is now **✅ measured (T13, rows 18/19, read at 98 and
99)**: `LoadParam 1` = action (`0` next, `1` throw, `2` return — `0` is the
fall-through, never compared for), `LoadParam 2` = value; status slot
`0/1/2/3` = not-started / suspended / executing (re-entry trap) / completed;
the env slot numbers are **per function**, so the matcher must find the slot
from the `throwTypeError("...executing generators")` trap, not by index. The
body is a `__pc` state machine inside nested `try`s; each suspension is
`store status 1, store yield-index k; return {value, done:false}` and the
resume is a `JStrictEqual` chain on the index — recovering `yield` means
re-threading straight-line code across arms while keeping every `try`
region's membership. Row 18 still lists what is unpinned (action codes > 2,
`yield*` delegation at ≥97).
*Fallback:* `__hbc_makeGeneratorLowered` stays (provably correct floor).
*Evidence:* execute `.next/.throw/.return` interleavings on the v99 VM for
23–26 and diff against the recovered `function*` under Node; arm-count and
try-nesting histogram of generators in the RN template bundle; confirm the
driver-function shape for async (row 19) so `async-recovery` shares the
matcher.
*Spec:* [`37-gen-lowered.md`](37-gen-lowered.md) (2026-12-13). Steps 1-2
(slots, arm graph) and step 4 for generators with no source `try` around a
yield (plus the section 3.3 forks/throws/loops) are built as pure code
(`src/passes/gen-lowered/analyse.ts`, `rebuild.ts`, with unit tests), not yet a
registered rung. It pins the measured v98/v99 shape (identical at both versions):
four per-function env slots (status, resume index, handler index, thrown
value), the source `try` as a handler-index slot plus a `while (true)` re-dispatch
rather than a bytecode region, `finally` bodies duplicated into every
`.return()` arm, and `yield*` as an inlined delegation loop. Fixtures 900-906
and `tests/gate/passes/gen-lowered.test.ts` (acceptance cases still `todo`) are
its evidence; the Hermes v98/v99 VMs agree with Node on all four.

### 5.3 `jsx-recover` (D20)
*Hard:* the callee is never a name — Metro gives `(0, r.jsx)(T, {…})` with `r`
a `__hbc_b_requireFast(n)` result the decompiler refuses to resolve; proving
"this is React's `jsx`/`createElement`" needs the deps fingerprint (D17) to
identify module *n*. Props spread (`copyDataProperties`), `key`, children
arrays vs varargs, and `jsxs` all change the shape; a wrong match prints JSX
for an unrelated call with the same arity.
*Fallback:* none applied; output stays `jsx(T, {…})`.
*Evidence:* counts of the three call shapes in the RN template and
react-navigation bundles at 94/99; a fixture pair (`createElement` classic
runtime, `jsx` automatic runtime) compiled through Metro; a ✅ row.

### 5.4 `closure-naming`
*Hard:* `_e1_0` is one slot shared by every function in the env chain; a name
must be chosen once per slot and applied in all of them, which no per-site
`match` can see. Evidence for the name exists only in property keys and
`displayName`s at `-O`; the choice must not capture a free name in any
function touching the slot (shadowing across depths). This is a module-level
analysis, i.e. a framework addition (§7.4), not a bigger matcher.
*Fallback:* `_eD_S` stays (already readable and unique).
*Status (2026-12-14):* landed, spec 38 (registered after web-dead-store, before
var-naming); slots without a once-stored named closure keep `_eD_S`.
*Evidence:* per-bundle histogram of slot uses per slot and name-evidence
availability; confirm rows 13/14 at 96/98.

### 5.5 `string-array-decode`
*Hard:* the accessor is a real function (rc4/base64 + rotation, per
`tests/fixtures/OBFUSCATION.md`) that must be *evaluated*, not matched;
evaluation in-process is a sandbox and a supply-chain question, and the
rotation prelude has side effects the decoder depends on. No catalogue row
exists, so PL-06 refuses the rung today.
*Fallback:* calls stay; every other rung still fires around them.
*Evidence:* a row from the `.obf` variants at 94 and 99 describing the
accessor's bytecode shape; a whitelist of the decoder shapes we will evaluate;
a measured count of decodable sites in the hardened tier.
*Status (2026-12-13):* spec 36 written; the pure decoder core
(`src/passes/string-array-decode/decoders.ts`, whitelisted none/base64/rc4
families with the accessor's cache modelled, no code execution) is tested;
the stage-B matcher (`match.ts`, 4 fixtures at v94/v99) is tested too; the
every-variant sweep, catalogue row R20 and registration are still queued
(skipped acceptance tests).

---

## 6. Measurement

Reported in the project status per rung and in aggregate, produced by one script
(`tools/passes-metrics.mjs`, batch 1) over `tests/fixtures/constructs/**` at all
five versions × base/`.min`/`.obf`, plus the RN template bundle.

**Per rung:** `sites rewritten / abandoned` (from the driver records, already
printed by `--emit-tree`), abandonment reasons histogram, versions where it
fired, wall time.

**Residue metrics** (share of functions containing none of the token, counted
on the printed output):

| Metric | Owner rung(s) | Baseline (M4) |
|---|---|---|
| `while (true)` | loop-cond, for-header | ~0 % free |
| `Reflect.apply` / `Reflect.construct` | call-shape | 0 % |
| raw `rN` identifiers | expr-rebuild, var-naming | 0 % |
| `in r` global guards | global-access | 0 % |
| labels `L\d+:` | label-clean | — |
| `__pc` / `__exc` | try-clean, finally-dedup | — |
| `_fnN` names | fn-naming | 0 % |
| `_eD_S` slots | closure-naming | — |
| `__hbc_makeGenerator*` | yield-recovery, gen-lowered | — |
| round-trip exact functions (M6) | all | 20.8 % |

**"N/53 recovered".** A construct fixture counts as recovered when, at every
version it compiles at and for base/`.min`/`.obf`: (1) verdict PASS with
passes on and off (PL-09); (2) the fixture's owner rung fired on every site
its `docs/lowering` file lists, 0 abandoned; (3) the owner metric's residue is
0 in that fixture's functions; (4) the printed construct matches `source.js`'s
construct kind (a `for` fixture prints `for`). Fixtures with no rung (§1's
"not rungs" list) count as recovered once (1) holds and `rN`/`Reflect.apply`
residue is 0 — the readability rungs are their owner. Denominator stays the 53
STATUS counts today; `55-typeof-is-masks` joins when `literal-forms` lands.

Acceptance bar per batch: every rung green on its targets, no metric
regresses, `--passes=none` byte-identical, gate ≤ 90 s.

---

## 7. Framework changes required before batch 1

1. **Stage-B driver.** `src/passes/driver.ts` is stage A only and
   `emitModule`'s `passes` hook runs between structurer and lowering. Add a
   hook between `lowerInstruction` and `printProgram` (`src/emit/index.ts`),
   a stage-B `applyPasses` over `ast.ts` statement lists (post-order over
   `func` bodies innermost first), a `PassContext` without `structured`, and
   `--emit-ast` mirroring `--emit-tree`. Spec 07 §5.5's injection already
   assumes this exists; nothing runs it.
2. **PL-06 for readability rungs.** `catalogue: []` fails the gate, but
   `expr-rebuild`, naming, `global-access`, `call-shape`, JSX and the
   obfuscation rung recognise no Hermes idiom. Add a "Readability rows" section
   to the catalogue (`R1…R7`, confidence = the baseline sample they were read
   from) so `catalogue: ["R1"]` satisfies the same check; do not weaken the
   rule for idiom rungs.
3. **`LoopForm.iter`.** `for-in`/`for-of` need `{ kind: "for-in" | "for-of"; iter: BlockId; close: BlockId[] }`
   on the annotation; the emitter prints from it and falls back to `while`
   when the blocks are not where declared, exactly as `init/step` does today.
4. **`ctx.module`** (read-only): bytecode function names, the env/closure
   graph from `src/cfg`, and the deps fingerprint verdict per module — for the
   naming rungs and JSX only. Added to `tree.ts`, not imported by rungs.
5. **Spec location.** D12a names `docs/specs/passes/NN-<name>.md`; the README
   says the catalogue detail file is the spec and no such directory exists.
   Resolution: idiom rungs are spec'd in `docs/lowering/<idiom>.md` §§1–7 as
   the README says; readability rungs (R-rows) get `docs/specs/passes/NN-<rung>.md`
   in the same seven-section format; this page is `00-`. Update D12a's text.
6. **`Pass.versions?`** — an optional predicate the registry applies so a rung
   that cannot fire at a version is skipped (and reported as such) instead of
   matching every node to return `null`.
7. **Hoist `items`/`isBreakTo`** from the two shipped rungs into `tree.ts`
   (§4.1) so batch 1 does not copy them a third time.

### 7.x Testing a rung alone (explicit-ladder H2/H3)

New rung tests use the single-rung harness `tests/support/rung.ts` (`snapshotBefore` -> `runRung` / `runRungAcross`):
it replays the production ladder once, records each rung's real input, and runs that one rung on it, so a test sees
the exact tree the ladder hands over instead of a `skip`/`only` decompile that also changes every later rung's input.
Stage-B assertions go on one function's before/after, never the whole printed text. Worked migrations:
call-shape-late (rerun), for-of (stage A, annotation walk), destructure (stage B, refusal fixture and mutated rewrite).
See `src/passes/README.md` "Testing one rung on one fixture".
