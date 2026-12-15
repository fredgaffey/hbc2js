# 37 — Types as a layer: TypeScript-checked output (`--emit ts`)

**Status: experiment run 2026-12-14. Bug detector: NO-GO (§12.3).
AI readability tier: conditional GO, with the misleading rate not yet
established (§12.7).** Nothing in §8
is built. §6 was the experiment to run *before* any build; its results, the
commands, and the per-criterion verdicts are in §12. The classifier and the
measuring scripts are kept as the negative result (`tools/types/`).

**The idea in one line.** Emit types *on top of* the JavaScript hbc2js already
emits, so a type checker can check the decompiled code. It is a **layer, not a
replacement**: the emitted JavaScript stays byte-identical (modulo comments),
types erase to that same JavaScript, and so every equivalence and exactness
result (D2, D3, D14, spec 31/33) carries over unchanged.

**What it is for, in priority order.**

1. **A bug detector.** `tsc` run over the typed output finds places where the
   decompiled code contradicts itself: a value proved to be a number that gets
   called, a name used that is never bound, a comparison that can never be
   true. Some of these are decompiler bugs that equivalence never reached,
   because no trace ran that path (§5).
2. **Safer editing for humans and agents.** A typed tree tells an editor or
   an agent what a value is (a `react-native` `View` prop bag, a `Promise`, a
   string), so it can edit with less reading and fewer mistakes (spec 28's
   audience, §4).
3. **Less complexity.** Types document intent that register-shaped code hides,
   such as which `r3` holds a string and which holds a callback.

---

## 0. Finish line, and what this spec is NOT

Finish line for the build (§8), not for this document: on
`tests/fixtures/bundles/rn-template-0.72`, run
`hbc2js export … --emit ts --out T`, then `cd T && npm install && npx tsc -p .`.
It must exit with zero errors of class **D** (§5.2) that are not already
filed, and every emitted annotation must carry a provenance row (§2.3).
Removing every comment from `T/src/**/*.js` must give the same bytes as the
`--emit js` tree (§3.4, the identity gate).

Not in scope:
- **Changing emitted code for the type checker's benefit.** We never add a
  cast, a `!`, an `as`, a narrowing `if`, or a class-field declaration. If
  the checker needs one, the annotation is wrong or missing. The code is
  never right to change.
- **Source-level TypeScript recovery.** Type *names* from the original
  source (interfaces, enums) are erased by Babel/Metro before Hermes ever
  sees them. We infer *structural* types. We never claim the author's types.
- **Flow.** React Native's own sources are Flow, but bundled code carries no
  Flow. RN 0.71+ ships `.d.ts`, and that is what we consume.

---

## 1. Type sources, ranked

Ranked by trust first and yield second. Each source has a **provenance label**
(§2.3) that travels with every annotation it produces.

| Rank | Source | Label | Sound? | Where it applies |
|---|---|---|---|---|
| 1 | Library types for `deps`-identified packages | `library` | no (DefinitelyTyped can be wrong), but *external*: we never write these into app code | every `require("P")` that §5 of spec 29 substituted |
| 2 | RN / Hermes host API types | `library` (host) | the same as rank 1, for RN's `.d.ts`; our hand-written host shim is checked by fixtures | globals: `HermesInternal`, `nativeModuleProxy`, `__turboModuleProxy`, `__d`, `__r`, `__DEV__`, `print` (fixtures) |
| 3 | Bytecode-derived facts | `bytecode` | **yes**, by construction | opcode result kinds, literal buffers, `CreateClass` / class-recover |
| 4 | Usage-based inference (our own, beyond tsc's) | `inferred` | yes only under the join rule (§2.1) | parameters, environment slots, module exports |
| 5 | Cross-module flow (Metro ids → exports) | `inferred` (cross-module) | the same as what it carries | `require(<id>)` edges in `index/modules.json` |
| 6 | AI proposals (§4) | `ai-suggested` → `ai-verified` | no until verified, then bounded (§4.4) | whatever ranks 1–5 left `any` |

**Top source: rank 1.** It has the largest yield for the least work. A
confirmed package that spec 29 §5 substitutes becomes a real
`require("react-native")`, and the export tree's `npm install` brings in that
package's own `.d.ts` (RN ≥ 0.71, most modern libraries) or its `@types/P`. tsc
then types every value that crosses that boundary, for free. The value of
rank 3 is different: it is the only source that can be *wrong only if the
decompiler is wrong*. That makes it the one that powers the bug detector.

### 1a. Library types (`deps` → `.d.ts`)

- **Which packages.** Exactly the packages spec 29 §5.2 substitutes (S1–S4
  hold): one boundary module, closed, confirmed, with a known version. There
  the import specifier is the bare package name, so TypeScript's normal
  `node_modules` resolution attaches the types and we write nothing.
- **Vendored packages get no library types.** A package that fails S2/S3
  stays under `src/_vendor/<pkg>/`, and §5.1's granularity problem applies:
  we do not know which *file* of `P` a vendored module is. So we never write
  `@type {typeof import("P")}` onto it. That type is unsound when the module
  is `P/lib/utils`. Vendored modules get ranks 3–5 only.
- **Versions.** The exact `confirmedDeps[].version` goes in `package.json`
  `dependencies`, as it does today. For types:
  1. If the installed package has a `types`/`typings` field or an `index.d.ts`,
     use it. Nothing is added.
  2. Otherwise add `@types/P` to `devDependencies` at `~<major>.<minor>` of
     the confirmed version. DefinitelyTyped tracks major.minor.
  3. If no such `@types` version exists, emit a one-line
     `declare module "P";` in `types/untyped-modules.d.ts`. The package's
     exports are then `any`, and that row is logged.
  `react` is special, because RN ≤ 0.70 needs `@types/react` at the
  `reactVersion` major. The export manifest records each choice:
  `EXPORT.json types[] = {package, version, typesFrom: "bundled"|"@types@x.y"|"untyped", confidence}`.
- **Never across a guessed version.** `guessedDeps`/`hintedDeps` never
  contribute types. This is the same D17a rule as code substitution.

### 1b. RN and host API types

- `react-native`'s own types cover `NativeModules`, `StyleSheet`, components,
  and `AppRegistry` whenever RN is substituted. If it is not substituted (S4,
  the RN version is unknown), we attach no RN types at all. We do not guess
  the framework version for types either.
- **`types/hbc2js-host.d.ts`** is hand-written and small, one per HBC version
  band. It declares the Hermes/Metro globals the decompiled tree touches, with
  the narrowest type that is still certainly true. Examples:
  `declare var __DEV__: boolean;`,
  `declare function __d(factory: Function, id: number, deps?: number[]): void;`,
  and `declare var HermesInternal: any;`. That last one is `any` on purpose:
  its surface changes between versions and we have no oracle for it. The
  runtime helpers hbc2js emits itself (`__hbc_makeGeneratorLowered`, the D9
  shim, the `str` helper in fixture 43) get exact JSDoc in their own emitter
  source. They are ours, so they are rank-3 trust.
- **Native modules (spec 27).** The native-side index knows which method
  *names* a native module exports, but not their parameter types. We emit
  `{ [method]: (...args: any[]) => any }` for that module. Here
  `any`, not `unknown`, is deliberate (§2.2).

### 1c. Bytecode-derived facts (the sound core)

These facts are true for every execution, because the Hermes VM gives the
opcode's *result* one fixed type. Opcode names come from the MIT
`BytecodeList.def` (`third_party/hermes/hbc94/`) and our generated
`src/tables/`:

| Opcode(s) | Result type | Note |
|---|---|---|
| `AddN`, `SubN`, `MulN`, `DivN` | `number` | hermesc emits them only when it has proved both operands are numbers |
| `AddS`, `AddEmptyString`, `TypeOf` | `string` | |
| `Not`, `Less`, `Greater`, `Eq`, `StrictEq`, … `IsIn`, `InstanceOf` | `boolean` | |
| `ToNumber`, `URshift`, `GetArgumentsLength` | `number` | `URshift` throws on a bigint, so the result is never a bigint |
| `ToNumeric`, `Inc`, `Dec`, `Negate`, `BitAnd`, … | `number \| bigint` | **not** `number`: fixture 46 (`bigint-arithmetic`) is the counter-example |
| `ToInt32` | `number` | |
| `LoadConstString`, `LoadConstDouble`, `LoadConstInt`, `LoadConstZero`, `LoadConstTrue`, `LoadConstBigInt` | the literal's type | printed as `string`/`number`/…, never the literal type, so the binding stays widenable |
| `CreateRegExp` | `RegExp` | |
| `NewArrayWithBuffer` | `any[]` (with the element type only if every element is one primitive kind) | arrays are mutable, so this is an *open* element type |
| `NewObjectWithBuffer` | **no annotation** (see below) | |
| `CreateClass` / `class-recover` output | the class itself | tsc infers it from the `class` syntax already. We add nothing |

**Object shapes are never annotated.** A literal buffer proves the object's
shape *at creation*, and nothing after. Fixture `38-destructuring-object`
reads `obj.b` from `{a: 1}` (the source does this deliberately, to hit a
default), and a closed shape annotation would turn correct code into an
error. We let tsc infer the literal's fresh type and classify any
missing-property error as `G-shape` (§5.2), not D.

**Facts are per instruction, but annotations are per binding.** This is the
join rule in §2.1. A fact needs to reach the printed AST. Today `Origin`
(`src/emit/ast.ts`) is carried on *statements* (`init`, `expr`, …), not on
expressions. So the fact collector keys on the defining statement's
`{fn, start, end}` origin, which is enough for `let x = <expr>` and
`x = <expr>` defs (the only places an annotation attaches). When
`expr-rebuild` has inlined a def into a larger expression, there is no
binding left to annotate, and tsc infers the type from the expression
itself. Expression-level origins are **not** needed for the first build.

### 1d. Usage-based inference

This is our own inference, beyond tsc's. It is deliberately narrow:
- **Parameters.** If every call site of `_fnN` that the call graph resolves
  (artifact `calls-resolved.jsonl`) passes a rank-1/3-typed argument of the
  same type `T`, *and* the function does not escape (it is not stored to a
  property, returned, or passed as a value), annotate `@param {T}`. One
  unresolved or escaping use is enough to emit no annotation. In JS files,
  tsc treats unannotated parameters as `any`, so this is where most of the
  coverage gain is.
- **Environment slots (`_e<d>_<s>`).** The join over every store to the slot,
  across all closures that write it (spec 26 points-to / the env graph).
- We do **not** do property-type inference from reads (`x.foo()` ⇒ `x` has
  `foo`). That is the AI's job (§4), and it must be verified.

### 1e. Cross-module flow

In `checkJs` mode, TypeScript already follows CommonJS: a module's
`module.exports = …` is typed from its body, and `require("./path")` resolves
to it. The export tree (spec 29 §3.2) writes real relative specifiers, so
**cross-module types come for free**, as long as the requires are literal
paths. Our work is limited to:
- the `--tier flat` / registry-call forms (`__r(412)`, `_$$_REQUIRE(_dependencyMap[3])`),
  which tsc cannot follow. For each one we emit a JSDoc
  `@type {typeof import("./path/to/module_412.js")}` on the binding. This is
  sound, because the edge target comes from `index/modules.json`'s `DepEdge`;
- modules whose `exports` are mutated after the factory returns (lazy
  `Object.defineProperty(exports, …)` getters): tsc sees these, and we add
  nothing.

---

## 2. The soundness rule

> **An annotation we emit is either provably true of every execution under
> the Hermes VM, or it is not emitted.** The fallback is no annotation, which
> leaves tsc's own inference, and that is `any` for a JS parameter.

### 2.1 The join rule

A binding `x` gets `@type {T}` only if **every** def of `x` that reaches any
use has a fact (rank 3, or a resolved rank 1/5 type) and the union of those
facts is `T`. If even one def has no fact, there is no annotation. This is
why the layer runs **after `reg-split`** (§7). Before it, one register
carries many unrelated values. The pilot (§6.0) shows exactly this:
`02-while-loop`'s `r1` holds `print`, then a call result, then a number, and
7 of the 14 non-strict errors are this pattern.

### 2.2 `any` vs `unknown`

The brief's fallback is "`unknown`/`any`". We pick **`any` for every emitted
fallback** and use `unknown` only *in metrics*. Here is why. `unknown`
forces a narrowing at every use, and decompiled code (like the original JS)
does not narrow. So an `unknown` produces a false error at every property
read. That is wrong for both purposes: it buries real D-class errors, and it
misleads readers by implying the code is broken. The metric "% typed" (§6)
counts `any` and `unknown` alike as untyped.

### 2.3 Provenance, per annotation

Every annotation the layer writes has one row in `types.jsonl` (in the
artifact, spec 10, and in `EXPORT.json`'s `typesRef`):

```json
{"module":412,"fn":1234,"binding":{"fn":1234,"reg":7},"name":"count",
 "type":"number","label":"bytecode",
 "evidence":[{"k":"opcode","op":"AddN","fn":1234,"ip":88}],
 "verifiedBy":null}
```

- **`label`** is one of `library | bytecode | inferred | ai-suggested | ai-verified`
  (§4.3).
- **`binding`** is the Design-D binding id `{fn, reg}` (docs/RENAME.md).
  Types are stored as an **overlay**, the same as names: they are applied at
  render time and are revertible, and the faithful render is untouched.
  `hbc2js type get|set|revert|list` mirrors `hbc2js name`.
- **`--types-provenance=inline`** prints a short tag next to the JSDoc
  (`/** @type {number} */ // t:bytecode`) for reviewing. It is off by default.

### 2.4 Interaction with D11, D12, D14

- **D11 (fixture-driven).** Each fact kind lands with a construct fixture
  that exercises it. Its red→green test is "the annotation appears, and
  `tsc --checkJs` over the fixture output gives zero D-class errors". The
  full-corpus run is the regression gate (§9).
- **D12 (matcher + writer + checker).** The type layer is **not a rung**,
  because it never rewrites the AST. It does reuse the D12 shape: a *fact
  matcher* (opcode → type), a *writer* (overlay row → JSDoc at render), and a
  *checker*. The checker is twofold: (a) the identity gate (stripping
  comments gives the untyped bytes, §3.4), and (b) a per-fixture `tsc` run
  that rejects an annotation causing a new error, exactly as a D12 `check`
  failure leaves the correct-but-ugly form.
  `docs/LOWERING-CATALOGUE.md` gets a "type facts" table, one row per opcode
  group above.
- **D14 (the Hermes VM is ground truth).** A fact describes what the
  **bytecode** computes, never what `source.js` says. Where Hermes and the
  spec disagree (per-iteration `let`, TDZ with shadowing, sloppy `arguments`
  aliasing), types follow the VM. Two consequences. First, `arguments`-
  aliased parameters (fixture 49) get **no** `@param` type, because a write
  to `arguments[i]` retypes them in a way tsc cannot model. Second, `tsc`'s
  TS2448/TS2454 ("used before declaration/assigned") on a TDZ-divergent
  fixture is a *model* difference, not a bug. Those fixtures go in the
  classifier's known-divergence set.
  Exactness (equivalence verdicts) is untouched **by construction**. Types
  are comments, the oracle runs the same bytes, and §3.4 proves "the same
  bytes".

---

## 3. Output forms, designed twice and compared

### 3.1 (i) `.ts` files

Each `module_<id>.js` becomes `.ts`, with inline annotations
(`let count: number = …`, `function f(a: string)`).
- **For:** the most readable form, the native TS idiom, and agents like it.
- **Against:**
  - Erasure is not free. To get the JS back, something has to strip the
    types (tsc, Babel, or ts-blank-space), and "byte-identical after erasure"
    has to be *proven* for every file, on every toolchain version. That is a
    new exactness surface.
  - `.ts` mode is stricter about *JavaScript* than `checkJs`. A class that
    sets `this.label` through `Object.assign(this, {...})` (fixture
    `32-class-basic` at v99) is an error in `.ts` until a field declaration
    is added. A declared field (`label: string;`) **changes semantics** under
    `useDefineForClassFields` (it adds an own-property define). Only
    `declare label: string;` is safe. So the writer must know a trap the
    reader cannot see.
  - The export tree's Metro + Babel preset handles `.ts`, but the D3
    round-trip and `equiv --boot` harnesses consume `.js`. Every harness
    would gain an erase step.
- **Tiers:** `flat` output is register soup, and `.ts` would be mostly `any`.
  `jsx` needs `.tsx`.

### 3.2 (ii) JSDoc in `.js`, checked with `checkJs`

Each file keeps its `.js` name and its bytes. Annotations are block comments
(`/** @type {number} */`, `/** @param {string} a1 */`) on declarations and
functions only, plus a `// @ts-check` header. A `tsconfig.json`
(`allowJs, checkJs, noEmit, strict:false, skipLibCheck, jsx: preserve`) sits
at the tree root.
- **For:**
  - Erasure is the identity. Comments are already part of the output
    (`// fn#N "name"`), every harness ignores them, and the identity gate is
    a token-stream compare, which is trivial.
  - The export tree's build is unchanged (spec 29 §0's finish line holds
    as-is).
  - `checkJs` already understands CommonJS `require`/`module.exports` (§1e)
    and constructor-assigned `this.x` properties.
  - Every tier works: `flat` gets the few facts that survive, and `jsx` works
    under `jsx: preserve`.
- **Against:** JSDoc is noisier than inline types, and casts
  (`/** @type {T} */ (e)`) need parentheses. We never emit casts (§0), so
  that does not matter.

### 3.3 (iii) A sidecar `.d.ts` per module

`module_412.d.ts` describes `module.exports` of `module_412.js`.
- **For:** zero change to `.js`, and a clean module-surface contract for
  agents.
- **Against:** a `.d.ts` covers only **exports**. Locals, parameters,
  registers, and environment slots get nothing, and that is where the
  bytecode facts and the bug detector live. In `checkJs` the `.d.ts`
  *shadows* the `.js` (TS prefers the declaration). So a wrong export type
  hides the inferred real one, and the bug detector goes blind exactly at
  module boundaries. It also duplicates what §1e gets for free.

### 3.4 Decision: (ii) JSDoc + `checkJs`

Rationale:
1. **Exactness by construction.** The only transformation is adding
   comments. Gate test: `stripComments(typed) === stripComments(untyped)`
   for every construct fixture at every version and every export tier. It
   runs in milliseconds and covers all of it.
2. **Every tier and the rebuild path are unchanged.** `--emit ts` is a flag
   on top of `--tier passes|flat|jsx` and `--substitute`. The tree still
   passes spec 29 §0 and spec 33's boot proof with no new step.
3. **Coverage where the bugs are.** Locals and parameters are covered, which
   the `.d.ts` form does not do.
4. **(i) can still be derived later.** If the owner wants `.ts` for
   readability, a mechanical JSDoc → TS transform of a typed tree is
   possible (`tsc --declaration` handles the surfaces, and a codemod handles
   the locals). It becomes a *view*, not the source of truth, so the
   exactness argument stays with (ii).

`.d.ts` files *do* appear, but only for things that are not modules:
`types/hbc2js-host.d.ts` (§1b), `types/untyped-modules.d.ts` (§1a), and
the native-module shim. The name `--emit ts` is kept for the CLI because it
is the owner's term. The manifest says `"emit": "ts-jsdoc"`.

---

## 4. AI as a type source (owner addition)

Ranks 1–5 leave many bindings `any`, mostly function parameters of
first-party code and object shapes. A cheap model (Haiku, the spec 28
backend) can propose types in bulk. The goal is the same as spec 28's names:
**less complexity, safer editing**. A wrong type cannot change behaviour,
but it can mislead. So an AI type follows spec 28's discipline exactly: it is
a hypothesis until it is verified.

### 4.1 Fitting the readability architecture

- **New job kind `suggest-types`** on the spec 23 queue, run by the existing
  `WorkerBackend` (`HaikuBackend` / `ClaudeCliBackend`). The context is the
  same `get_context` bundle (function source, xrefs, strings), plus the
  bindings' *current* types and labels, so the model only fills `any`s.
- **The output is overlay rows** (§2.3) with `label: "ai-suggested"`,
  `who: "worker:haiku"`, `tier: "suggested"`, and a model confidence. A
  worker never promotes its own rows (READABILITY.md, "What an accepted
  rewrite is stored as"). `promote_change` refuses `who: worker:*`.
- **Scope** is spec 28 §3's: `src/` only, evidence-directed order (high fan-in
  first), cached by content hash `(kind, body, context, current-types)`, and
  `--budget-usd` caps the batch.
- **Shape proposals are typedefs, not edits.** For an object parameter the
  model proposes `@typedef {{id: string, onPress?: Function}} ItemProps`.
  This is an *open-enough* shape (optional members for properties seen only
  on some paths).

### 4.2 Verification gates

An `ai-suggested` row becomes **`ai-verified`** only if it passes both gates.
Failing either one rejects it (the row is kept as `rejected` with its reason,
for the cost/quality metric).

**(1) Static: the type must agree with every use and every other source.**
Insert the type into the overlay, re-render the affected module *and every
module that imports it* (through the `DepEdge` reverse index), and run `tsc`
incrementally (a `--build` project with one project per module group, so the
check is local). The gate passes iff the **set of tsc diagnostics does not
grow**. Any new error, whether a contradiction with a use, a library type,
a bytecode fact, or another verified type, rejects the proposal. A
proposal that is *wider* than what ranks 1–3 already prove is rejected as
useless. Cost: one incremental tsc per proposal batch (proposals are batched
per module, and one rejected member re-runs that batch without it). This is
about 1–3 s per module on rn-template's size.

**(2) Dynamic: observed values must inhabit the type.**
- **Recording point:** function entry and return, for the functions that
  carry proposals only. The spec 31 boot harness already runs the bundle
  under a recording host. We add a `typeProbe` hook that the instrumented
  render inserts at those boundaries only (like spec 29 §4.5's
  `--instrument=modules`). The hook records a **type summary**, never a
  value: `typeof`, `Array.isArray`, own-key set (capped at 32), constructor
  name, `null`. So no app data is recorded (privacy, and spec 12's secrets
  rule).
- **Sources of runs:** `equiv --boot` (spec 31/33), and crawl/device runs
  (spec 30) when available. Fixtures run under the Hermes VM harness.
- **The check:** each summary must be assignable to the proposed type (a
  small structural checker over summaries, not tsc). A violation rejects.
  **Not observed** is not a pass. A row that passes static but was never
  reached stays `ai-suggested`, with `verifiedBy: "static-only"`, and is
  shown as such.
- **Cost:** a probe on a function boundary is one `typeof` plus a
  `Object.keys` on objects. It is bounded, because only proposal-carrying
  functions are instrumented and one boot run serves every pending
  proposal. Expect less than 2× boot time. The probe is never on the
  default path.
- `ai-verified` = static PASS and dynamic PASS with ≥1 observation per
  annotated position. **Auto-promote is off.** A human or an opt-in
  evaluator (READABILITY.md landing 5) promotes, the same as names.

### 4.3 Provenance labels and how trust is surfaced

| Label | Meaning | Shown as |
|---|---|---|
| `library` | from a substituted package's `.d.ts` or the host shim (tsc-resolved, not written by us) | normal |
| `bytecode` | rank 3 fact, sound | normal |
| `inferred` | rank 4/5 under the join rule | normal |
| `ai-verified` | AI, passed both gates | normal, with a `✓ai` marker in the UI and MCP |
| `ai-suggested` | AI, static-only or unverified | **dimmed** in the UI. The JSDoc is printed only with `--types ai-suggested`; by default it is *omitted from the emitted tree* |

- **MCP / agent surface:** `get_context` returns each binding's type *with*
  its label and evidence. An agent prompt (skills) states that `ai-*` types
  are hints, and that only `bytecode`/`library` types may be relied on for a
  rewrite's safety argument.
- **In the emitted tree** (default `--types verified`): `library`,
  `bytecode`, `inferred`, and `ai-verified` are emitted. `ai-suggested` is
  not. The provenance tag is inline only on request (§2.3).
- **The bug detector (§5) uses only `bytecode`/`library`/`inferred`.** An
  error that involves an AI type is never filed as a decompiler bug.

### 4.4 The safety argument and the "misleading" risk

- **Behaviour.** Types are comments (§3.4). The identity gate proves the
  bytes are unchanged, so a wrong type, AI or otherwise, **cannot change
  behaviour or any equivalence verdict**. This holds unconditionally.
- **Misleading.** The real risk is that a reader or agent trusts a wrong
  type, and then makes an *edit* that is wrong. Edits through spec 28's
  rewrite path are equiv-gated, so a wrong edit is *caught* when a trace
  covers it. The residual risk is an edit on an uncovered path that was
  made because of a wrong type.
- **Quantified:** define the **misleading rate** `M` = the share of emitted
  `ai-verified` annotations that are wrong. It is measured on **truth apps**
  (D17d: our own builds, where the TypeScript/Flow source types exist). There
  we compare each verified type with the source-declared type, *structurally
  and after erasure-relevant widening* (a source type `UserId` = `string`
  counts as matching `string`). Wrong means "not a supertype of the source
  type, and not inhabited by it". Gates bound `M` as follows:
  - Static gate: any type contradicted by an existing use is rejected, so
    the surviving errors are only those no use can contradict. Those are
    *over-narrow on unobserved paths* (for example, `string` where `null`
    also flows on an error path).
  - Dynamic gate: rejects over-narrowing on every *observed* path.
  - So `M ≤` (the share of annotations whose counter-example lies only on
    unobserved paths). We report `M` together with the boot-coverage of the
    verified functions. **Target: `M ≤ 2%`** on the truth app. Above 5%,
    `ai-verified` is demoted to "dimmed" too, until the gates improve.
  - Compare the `ai-suggested` rejection rate. If the static gate rejects
    more than 50% of proposals, the model or skill is the problem and the
    batch stops (the budget guard).

---

## 5. Types as a bug detector

### 5.1 The run

`hbc2js types check <export-dir> [--json]` runs `tsc -p` through the
TypeScript compiler API (not the CLI, so the classifier gets nodes, not
text). It classifies each diagnostic and writes `types-check.jsonl`. `tools/
findings.mjs import --source tsc` takes the D-class rows. The sweep runner
(`tools/sweep/run-app.sh`) gains it as a static step, next to
`tools/sweep/static.ts`.

### 5.2 The error classes

Each diagnostic is classified by (TS code, the binding labels involved,
where it is):

| Class | Meaning | Typical codes and signals | Goes to |
|---|---|---|---|
| **D** decompiler-bug candidate | the decompiled code contradicts a *sound* fact | TS2304 / TS2552 (unbound name: the `STUB:E_UNBOUND_IDENT` family); TS2349 / TS2722 (calling a `bytecode`-typed non-function); TS2367 (a comparison with no overlap, both sides `bytecode`); TS2448 / TS2454 on a non-register binding outside the D14 divergence set; TS2588 / TS2300 (const reassignment, duplicate declaration); TS1xxx (syntax) | findings DB, `kind: miscompile` candidate |
| **G** inference gap | our types or tsc's model are too weak | TS2322 / TS2365 on an unsplit `rN` (register polymorphism); TS2339 on a literal-inferred shape (`G-shape`); TS2339 on `this.x` set via `Object.assign(this, …)` (`G-field`, a class-recover readability lead); TS7xxx (implicit any, strict mode only) | metrics; `G-field` and `G-shape` leads go to readability |
| **L** library boundary | a value that crosses into a `library` type does not conform | an error whose related information points into `node_modules/**/*.d.ts` | sample triage: a `.d.ts` gap or a genuine app bug |
| **A** source-faithful | the original JS did this on purpose | TS2698 (spread of `null`/`undefined`); TS2339 on a fixture whose `source.js` also errors | ignored |
| **S** our scaffolding | inside an hbc2js helper | the file region of a runtime helper (`__hbc_*`, the D9 shim, the `str` helper) | fix the helper's JSDoc once |

**Calibration by differential tsc.** Where the source exists (every
construct fixture's `source.js`, and D17d truth apps), we run tsc over the
source *and* over the decompiled output, and match diagnostics by code and
by the source line the bytecode maps to. **An error in both is A.** An error
only in the decompiled output is D or G. This gives the classifier a
labelled training set before it meets a wild app.

### 5.3 The metric

- **Detector precision `P_D`** = confirmed decompiler bugs ÷ D-class
  candidates triaged (bugs are counted as *clusters*, with the findings DB's
  cluster signature `TSC:<code>:<pattern>`).
- **Novel yield `Y`** = confirmed miscompile clusters found by tsc that were
  **not already** in the findings DB or `docs/BUGS.md`. This is per app. It
  is the number that justifies the layer.
- **Coverage `C`** = typed bindings ÷ all bindings (declarations, parameters,
  environment slots), where *typed* means tsc's `checker.getTypeAtLocation`
  is not `any`/`unknown`. It is reported per label, so the contribution of
  each source is visible.
- **Noise `N`** = the number of diagnostics per 1,000 lines by class. The
  trend matters: G should fall as passes improve.

A confirmed D bug follows the repo's hard rule: a construct fixture that
fails before the fix, named after the finding id.

---

## 6. The experiment (run this first, before any build)

### 6.0 Pilot (done while writing this spec, 2026-12-14)

10 small construct fixtures at v96 (v99 for the class ones), decompiled at
the default ladder. Then `tsc --allowJs --checkJs --noEmit` with a one-line
host shim `declare function print(...a: unknown[]): void`. Total time was
under a minute, with no library types.

| Mode | Errors | Breakdown |
|---|---|---|
| default (non-strict) | 14 | TS2322 ×5, TS2339 ×4, TS2698 ×2, TS2469, TS2365, TS2349 |
| `--strict` | 136 | mostly TS7006 (48) and TS7017 (46), implicit-any noise |

By §5.2 class (non-strict):
- **G-register ×7:** `02-while-loop`'s `r1 = print; … r1 = r4(…)` and
  `r1_2 = 5` reuse, plus the TS2349 "not callable" that follows from it.
  These are all register polymorphism that `reg-split` left.
- **G-shape ×3:** `38-destructuring-object`, `obj.b` on `{a:1}` and
  `.nested` on `{}`.
- **G-field ×1:** `32-class-basic` (v99), where `label` is set through
  `Object.assign(this, …)`. This is a real readability lead: class fields
  are not recovered as field syntax.
- **A ×2:** `41-spread-object`, `{...null, ...undefined}`.
- **S ×1:** `43-template-literals`'s emitted `str` helper, `"" + v` on a
  `symbol`.
- **D ×0:** expected on the gated construct corpus.

**Lessons:**
- Run non-strict. Strict's TS7xxx is ~90% noise.
- Register reuse dominates G. This confirms the "after reg-split" placement
  and the §2.1 join rule.
- The classifier rules in §5.2 separated all 14 by inspection.

### 6.1 E1: the whole construct corpus (gate-sized, about 30 min)

- Every `tests/fixtures/constructs/*` at v96 and v99, default ladder, with
  checkJs non-strict and the host shim.
- Also run differential tsc on `source.js` (§5.2 calibration).
- Measure the error counts by class, and every D candidate. Any D is
  triaged immediately, because the gate corpus is supposed to be clean.

### 6.2 E2: one app, with library types attached (about 3–4 agent-hours)

- **App:** `tests/fixtures/bundles/rn-template-0.72`. It is the smallest
  bundle, and its RN is known, so S4 passes and RN types attach. Run it on
  deb if local memory is tight. tsc over about 1k small modules fits in
  3 GB (`NODE_OPTIONS=--max-old-space-size=3072`).
- **Steps:**
  1. `hbc2js export … --tier passes --substitute safe --out T` (existing).
  2. In `T`: `npm install`. Add `@types/react@18.2` (RN 0.72 ships its own
     types), a hand `types/hbc2js-host.d.ts` (about 20 lines), and the §3.2
     `tsconfig.json`.
  3. `npx tsc -p T --noEmit` (non-strict), then the same with `--strict`
     for the record.
  4. A throwaway script `tools/types/measure.ts` (about 150 lines, TS API):
     `C` (§5.3) overall and for bindings that touch a substituted package;
     diagnostics by code and by class (the §5.2 rules); and a D-candidate
     list with module/fn/origin.
  5. Triage every D candidate. If there are more than 40, triage 40
     sampled by cluster. Confirm a miscompile by scoped
     `hbc2js decompile --fn N` plus `equiv --hbc` on a minimised repro, or by
     the round-trip corpus tool (`tools/e2e/roundtrip-corpus.ts --show`).
     File every confirmed one with `findings.mjs add --source tsc`.
  6. **Bytecode-fact headroom estimate (no emitter work):** count the defs
     whose opcode is in the §1c table and whose binding is currently `any`
     after tsc. That is an upper bound on what rank 3 would add to `C`.
- **E2-AI (owner addition, about 2 agent-hours plus model spend):**
  - Pick 200 `src/` functions in rn-template with at least one `any`
    parameter.
  - Run a `suggest-types` prompt through the existing Haiku backend.
  - Apply the static gate (§4.2-1) by hand-scripted overlay → re-render →
    tsc. Apply the dynamic gate with one `equiv --boot` run with the probe
    (§4.2-2). If the probe does not exist yet, record the static gate only
    and mark the dynamic gate "not measured".
  - **Measure:**
    - the share of `any` positions replaced by `ai-verified` types;
    - the static rejection rate;
    - the dynamic rejection rate;
    - the **tokens per 1,000 functions** (input + output, from
      `WorkerJobResponse.cost`);
    - `M` on the truth-app slice if one is available. The template app's
      own `App.tsx` source has real types, which makes it a small truth set.

### 6.3 Go / no-go for building `--emit ts`

**GO (build §8 in full)** if all of these hold:
1. **Bug value:** `Y ≥ 1` confirmed, novel miscompile cluster on E1+E2, **or**
   `P_D ≥ 20%` with at least 5 D candidates.
2. **Tractable noise:** D candidates form ≤ 30 clusters per app, and
   G + A + S ≤ 5 per 1,000 lines non-strict. Otherwise the output would
   drown its reader.
3. **Coverage headroom:** `C` with library types ≥ 35%, *or* the rank-3
   headroom (§6.2 step 6) would add ≥ 15 points.

**PARTIAL GO (bug detector only):** if (1) holds but (3) fails, ship only
`hbc2js types check` as a sweep step: the host shim, the tsconfig, and the
classifier. Do not build an annotation emitter. Effort is about 8 agent-hours.

**AI sub-gate:** build `suggest-types` only if E2-AI gives ≥ 25% of the
sampled `any` positions as `ai-verified` (or static-pass, if the dynamic
gate was not measured), a static rejection rate ≤ 50%, and a measured `M`
≤ 5% where measurable. Record tokens per 1,000 functions against spec 28's
naming cost as the reference.

**NO-GO:** if `Y = 0` and `P_D < 5%` on both E1 and E2, the type checker
finds nothing the equivalence and static sweeps do not already find. Then
keep the E2 script and the classifier rules in `docs/` as a negative result,
and stop.

---

## 7. Ladder placement

- **Not a rung.** The layer is a **render-time overlay** (§2.3), the same
  as the naming overlay. It runs after the whole pass ladder (after
  `var-naming`, the last rung), because:
  - annotations attach to final bindings, and `reg-split` must have run
    (§2.1);
  - names are final, so provenance rows are stable;
  - JSX is recovered, so `jsx: preserve` checks the real tree.
- **Fact collection** happens earlier and is read-only. It is one walk over
  the analysed functions (the same `SplitResult.analysis` export already
  holds, spec 29 §1, with no re-parse), keyed by statement `Origin`
  (§1c).
- **Pipeline:** `renderModuleReadable` → (`--emit ts`) `annotateTypes(module,
  facts, overlay)` → write. In `export`, the `tsconfig.json`, `types/`, and
  devDependencies are written by the boilerplate step (spec 29 §4).
- **Tiers:**
  - `passes`/`jsx` get the full annotation.
  - `flat` gets bytecode facts only. Its registers are unsplit, so the join
    rule annotates little, which is correct.
  - `stub` modules get `// @ts-nocheck`.

## 8. Build plan and effort (only on GO)

| Step | Agent-hours |
|---|---|
| E1 + E2 experiment + measure script (§6) | 4–6 |
| E2-AI sample run (§6.2) | 2 (+ model spend) |
| Host shim + tsconfig + types devDeps in `export` + `EXPORT.json types[]` | 3 |
| Fact collector (§1c table) + join rule + overlay store + `hbc2js type` CLI | 7 |
| JSDoc writer at render + identity gate (all fixtures × versions × tiers) | 3 |
| Usage inference: params + env slots (§1d) | 5 |
| Cross-module registry-require annotation (§1e) | 2 |
| Classifier + `types check` + findings import + sweep step | 4 |
| Fixtures + docs (catalogue table, this spec's acceptance) | 3 |
| **Core total** | **≈ 33–35** |
| AI `suggest-types` job + static gate + probe + dynamic gate + UI labels | +12 |

## 9. Test plan

- **Identity gate (gate tier):** for every construct fixture × version ×
  tier, `stripComments(emit --emit ts) === stripComments(emit)`. If this
  ever fails, the layer is broken. It is the exactness proof.
- **Fact fixtures (gate):** one new construct per opcode group in §1c, for
  example `number-ops` (`AddN` chain), `string-ops` (`AddS`/`TypeOf`),
  `numeric-bigint` (`Inc` on a bigint must *not* get `number`; this is the
  soundness counter-example). Each asserts the exact annotation and zero
  D/G errors from tsc.
- **Join-rule fixture:** one register holding `print` and then a number
  (from `02-while-loop`) must get **no** annotation when unsplit, and two
  correct ones after `reg-split`.
- **Soundness fuzz (sweep):** run the spec 09 fuzzer corpus through the Hermes
  VM with the dynamic probe (§4.2) on every `bytecode`-labelled binding. Any
  observed value outside its annotation is a bug in the fact table, and is
  a gate failure from then on.
- **Classifier tests:** the 14 pilot diagnostics (§6.0) are frozen as unit
  cases with their expected class.
- **Export (sweep):** rn-template `--emit ts` builds (spec 29 §0), boots
  (spec 33), and `tsc -p` gives zero unfiled D-class errors.
- **AI path:** `FakeBackend` returns one right type, one contradicted by a
  use, one contradicted only at runtime, and one on an unreached function.
  Assert verified / rejected-static / rejected-dynamic / suggested-static-only.

## 10. Risks

- **Fact carriage through rewrites.** `expr-rebuild` and friends could move
  a def so that a statement `Origin` no longer points at the defining
  instruction. Mitigation: annotate only bindings whose `init`/assignment
  statement's origin range contains exactly one def of that binding. If not,
  emit no annotation.
- **tsc's JS model is not Hermes's.** See D14: TDZ, `arguments` aliasing,
  and per-iteration `let`. Mitigation: the known-divergence set for the
  classifier, and no `@param` on aliased parameters.
- **Library type drift.** A wrong DefinitelyTyped version produces L-class
  noise. L is never filed as a decompiler bug, and the version rules are in
  §1a.
- **Memory/time.** A whole-app tsc on the larger bundles (expensify) may
  need 4–6 GB. Run it on deb. Never on a whole bundle in CI; the sweep only.
- **Noise kills adoption.** If G dominates, readers stop looking. The
  §6.3(2) gate exists for this reason. Non-strict is the default.
- **AI trust creep.** Agents may treat `ai-verified` as fact. Mitigation:
  labels in `get_context`, skills text, and the `M` threshold that demotes
  the whole tier.

## 11. Open questions

- Should `@typedef`s for recovered component props (`jsx` tier) be
  generated from JSX call sites (a rank-4 source, sound only with the join
  rule over every call site)? Deferred until E2's `C` is known.
- Does Static Hermes's typed mode (v99 `TypedLoadParent`, `FastArray*`)
  appear in real bundles? If it does, those opcodes are free rank-3 facts.
  Not observed yet.

## 12. Results of E1 and E2 (2026-12-14)

**Verdict: NO-GO.** The §6.3 NO-GO condition holds: `Y = 0` and `P_D = 0%`
on both E1 and E2. Every D candidate was explained by the type model, the
host shim, or the original source, and none by the decompiled code. PARTIAL
GO needs criterion 1, which fails too, so `hbc2js types check` is not built
either. Following §6.3, the scripts and the classifier stay in the repo as the
negative result:
- `tools/types/classify.ts` holds the §5.2 rules, with two refinements that
  E1 forced (see "Classifier changes" below).
- `tests/gate/tools/types-classify.test.ts` is its unit test.
- `tools/types/e1-constructs.ts` is the E1 driver.
- `tools/types/measure.ts` is the E2 step 4/6 script.

Machine: the shared Mac, load average 15–270 during the runs (a gate chain
was running), every run under `nice -n 19`. Times are wall-clock under that
load. TypeScript 5.9.3, Node 26.

### 12.1 E1: construct corpus

Command: `node tools/types/e1-constructs.ts --out <dir>` (default
`--versions v96,v99`). It does the default-ladder `decompile()` of every
`tests/fixtures/constructs/*/<ver>.hbc`, then a TS-API program with
`allowJs, checkJs, noEmit, strict:false, moduleDetection:force,
lib:es2022` plus a host shim (`print`, `HermesInternal`, `__DEV__`). It also
runs the same check over every `source.js` for the differential calibration.
Wall time was 67–88 s for both versions, decompile included.

| | v96 | v99 |
|---|---|---|
| fixtures decompiled / failed | 259 / 0 | 314 / 0 |
| non-blank lines | 49,352 | 72,096 |
| errors, non-strict | 599 | 585 |
| errors, `--strict` | 9,425 | 11,772 |
| G-register | 286 | 253 |
| G-shape | 142 | 99 |
| G-other | 95 | 108 |
| G-global | 5 | 5 |
| A (incl. differential) | 64 | 73 |
| S | 7 | 45 |
| D (refined classifier) | 0 | 2 |
| D (first-pass classifier, §5.2 as written) | 6 | 7 |
| G + A + S per 1,000 lines | 12.14 | 8.09 |

The most common codes at v96 were TS2322 ×211, TS2339 ×154, TS2365 ×38 and
TS2349 ×37. At v99 they were TS2322 ×215, TS2339 ×140, TS2349 ×39 and
TS2367 ×21. Of the `source.js` files, 68 have tsc errors of their own.

**Triage of all 13 first-pass D candidates (8 clusters). Confirmed
miscompiles: 0.** Every fixture involved passes the equivalence gate.
- **Global created through the global object, 5 + 4 candidates.** The
  fixtures are `141-define-property-observable-literal` (`g`),
  `310-review-guard-probes` (`Counted310` ×2), `314-review-guard-outer-local-name`
  (`Dyn314`) and `860-closure-naming-decl-alias` (`tag`). The source creates
  the global with `globalThis.X = …` or `Object.defineProperty(globalThis,
  "X", …)`, which checkJs treats as a declaration. The decompiled code writes
  through a register that holds the global object, so tsc never sees the
  declaration. That makes these **G-global**, not D.
- **`591-reg-reuse-loop-header-intra`, TS1345 on `r0`.** One register holds
  `print`'s `void` result and then `r3.flag`. This is **G-register**.
  TS1345 is a *semantic* TS1xxx check, not a syntax error.
- **`1132-class-accessor-undefined-reg-reused` (v99), TS2349 on `a1`.** The
  loop variable `r5` is reused for the closure and for the `push` result.
  `arr` is therefore inferred as `number[]`, and the later `a1()` is "not
  callable". This is a **G-register** cascade.
- **`343-private-return-override-stamp` (v99), TS2349 on `print2`.** The code
  is `print2 = r0.print`, where `r0` is the global object, which tsc types
  as `{}`. This is **G-global**.

### 12.2 E2: `rn-template-0.72`

Commands, in order:
1. `HBC2JS_WORKERS=1 nice -n 19 node src/cli.ts export
   tests/fixtures/bundles/rn-template-0.72/index.android.hbc --out T --tier
   passes --substitute safe` took 4 min 09 s. It wrote 435 modules: app 3,
   vendor 429, unclassified 3. **`substitutedPackages: 0`.** RN 0.72.17 was
   detected (`deps-signature-match`), but every RN module was vendored under
   `src/_vendor/react-native/`, none substituted.
2. `npm install --ignore-scripts` and `npm install -D @types/react@~18.2`.
   Then the §3.2 `tsconfig.json` (plus `moduleDetection:force`,
   `module:commonjs`, `lib:es2022`) and a hand `types/hbc2js-host.d.ts` of
   24 lines.
3. and 4. `NODE_OPTIONS=--max-old-space-size=3072 node tools/types/measure.ts
   T [--strict] --json e2.json`.

| | non-strict | `--strict` |
|---|---|---|
| files / non-blank lines | 437 / 137,691 | same |
| tsc program + diagnostics | 8.7 s | 12.0 s |
| errors | 1,124 | 17,120 |
| by class | G-shape 786, G-other 154, G-register 142, G-global 12, D 30 | G-implicit 15,292 (TS7006 ×7,112, TS7005 ×5,542, TS7034 ×2,445), G-shape 1,055, G-other 521, G-register 197, S 15, G-global 12, D 28 |
| G + A + S per 1,000 lines | **7.95** | |
| C (typed / all bindings) | **3,668 / 46,759 = 7.8%** | |
| C, library-typed slice | 0 bindings (nothing substituted) | |
| rank-3 headroom (step 6) | **5,137 bindings = 11.0 points** (an upper bound) | |
| D candidates / clusters | 30 / 14 | |

The most common non-strict codes were TS2339 ×786, TS2322 ×103, TS2469 ×35,
TS2353 ×34, TS2304 ×32, TS2538 ×25, TS2349 ×22 and TS2367 ×17.

**Triage of all 30 D candidates (14 clusters, all in
`src/_vendor/react-native/`). Confirmed miscompiles: 0.** None needed an
`equiv` run, because each one is explained without suspecting the code.
- **Host globals missing from the shim: 22 candidates, 11 clusters.** The
  names are `nativeRuntimeScheduler` ×11, `fetch` ×2, `clearImmediate` ×2,
  `Headers`, `Request`, `Response`, `XMLHttpRequest`, `self`,
  `MessageChannel`, and `DebuggerInternal`. RN reads them as host globals.
  The fix is shim scaffolding (S), not a decompiler bug.
- **`"unknown" === typeof x`, TS2367 ×4.** This is source-faithful (A).
  The shipped bundle itself contains `"unknown"!=typeof e.returnValue`,
  React's guard for old IE.
- **`Error3 = r0.Error; Error3(…)` and `define3`, TS2349 ×3.** `r0` holds the
  global object through a register that tsc typed `{}`. This is **G-global**.
- **`v22` "not callable: `[any, any]`", TS2349 ×1 (`module_65`, fn#857).**
  The `for (let v22 of …)` variable is reassigned to the function `v2` in
  the loop body. That is register reuse after `reg-split` naming
  (**G-register**). It is correct JS, because of per-iteration `let`.

### 12.3 Verdict per §6.3 criterion

| Criterion | Threshold | Measured | Verdict |
|---|---|---|---|
| 1 bug value | `Y ≥ 1`, or `P_D ≥ 20%` with ≥ 5 candidates | `Y = 0`. `P_D` = 0/13 (E1) and 0/30 (E2) = **0%** | **FAIL** |
| 2a D clusters | ≤ 30 per app | 14 (E2), 8 (E1) | pass |
| 2b noise | G + A + S ≤ 5 per 1,000 lines | **7.95** (E2); 12.14 / 8.09 (E1 v96 / v99) | **FAIL** |
| 3 coverage | `C` with library types ≥ 35%, or rank-3 headroom ≥ 15 points | `C` = **7.8%**, with no library types attached (see below). Headroom ≤ **11.0** points | **FAIL** |
| PARTIAL GO | (1) holds, (3) fails | (1) fails | not met |
| NO-GO | `Y = 0` and `P_D < 5%` on E1 and E2 | 0 / 0% on both | **met** |
| AI sub-gate | ≥ 25% verified, rejection ≤ 50%, `M` ≤ 5% | run later the same day | see §12.7 |

### 12.4 What could not be measured as written

Each item gives the closest substitute used. No threshold was changed.

- **"`C` with library types" (criterion 3, §6.2's premise that RN types
  attach).** `--substitute safe` substituted 0 packages on this fixture, so
  no `react-native` or `react` types reach any binding. That is why the
  library slice is empty. Substitute: `C` without library types (7.8%) plus
  the rank-3 headroom (11.0). Even if every bound were reached, 7.8 + 11.0
  is below 35, and the headroom alone is below 15. Criterion 3 fails on
  the headroom arm independently of library types. Why spec 29 §5 did not
  substitute RN here was not investigated (out of scope; a lead for the
  deps lane).
- **Step 6, "defs whose opcode is in the §1c table".** The export tree has no
  per-def opcode link yet (that is the §1c fact collector, which is §8
  work). Substitute: an AST proxy that counts a binding when at least one
  def's right-hand side has the result type the §1c opcode would produce:
  `- * / % < > <= >= == === != !== in instanceof >>>`, `+` with a string
  operand, `typeof`, `!`, literals, regex, and array literals. It ignores
  the join rule (one fact-shaped def is enough), so it is an
  *over*-estimate, and the verdict is unaffected.
- **Step 5 confirmation by `equiv --hbc` / round-trip.** Not run. No
  candidate needed it (§12.2), and the lane was low-compute.
- **E1 differential calibration "by the source line the bytecode maps to".**
  The matching here is per (fixture, TS code), which is coarser and could
  hide a D as A. Checked by hand: every A-labelled TS2304/TS2552 row names
  an identifier the fixture source leaves undeclared on purpose
  (`noSuchGlobal210`, `Late310`, `Gone310`, `IDBKeyRange`, …).
- **E2-AI.** This was not run with E1/E2. It was then run as the deciding
  experiment for a separate goal, an AI-typed *readability* tier, and the
  results are in §12.7.
- **`moduleDetection: "force"`** was added to the §3.2 tsconfig. Without it,
  checkJs puts script-shaped files in one global scope and reports
  cross-file redeclarations that do not exist at runtime.

### 12.5 Classifier changes forced by E1

The two rules below are in `classify.ts` and are frozen in its test. The
first-pass numbers are in the E1 table.
1. **`G-global`.** An unbound-name code (TS2304/2552/…) is G, not D, when
   the same file writes that name as a property: a string key, or
   `.name = …`.
2. **Only *syntactic* TS1xxx is D.** Semantic TS1xxx (TS1345) follows the
   register rule like TS2349.

### 12.6 What E1/E2 did show

These are kept as leads, not as reasons to build:
- **Register reuse and the global object held in a register are what
  checkJs reports most.** G-register is 286 + 253 + 142 errors, and
  G-global appears in both E1 and E2. Both are readability leads (spec 28),
  not bugs.
- **The tsc run is cheap.** 137k lines checked in 8.7 s, so cost was never
  the reason to stop.
- **Strict mode is 89% implicit-any noise**, which confirms §6.0.
- **If this is revisited,** the precondition is that substitution actually
  happens. RN must come from `node_modules` before criterion 3 can be
  measured as intended.

### 12.7 E2-AI: Haiku types as a readability tier

**The goal changed after §12.3.** The owner wants types that make the
output easier and safer to work with, built by an AI. The bug-detector NO-GO
stands. This section judges only the §6.3 **AI sub-gate**, treated as the
GO/NO-GO for a *readability tier*: `suggest-types` plus the static gate,
with the types emitted as JSDoc.

**Verdict: conditional GO.** Both static criteria pass with wide margins.
The misleading rate `M` was 0 wrong out of 22 positions that could be
measured. That sample is too small to establish `M ≤ 2%`. Its 95% upper
bound (rule of three) is about 14%. `M` must be measured on a larger truth
set before the tier is promoted from dimmed to normal (§4.3).

**Commands.** All were run on the E2 export `T` (§12.2). `W` is the work dir.
1. **Sample.** `node tools/types/e2-ai.ts sample T W` found 2,772
   functions whose every parameter is `any` after tsc. The sample is the 9
   app/unclassified ones (module factories and the app component), then a
   shuffle (seed 1214) of the 1,331 *named* vendored functions of at most 80
   lines. That gives 200 functions and **391 `any` positions**.
   - Deviation: spec 28 scope is `src/` first-party code, but this app has
     only 9 such functions, so 191 of the sample are vendored RN/React
     functions.
2. **Suggest.** `node tools/types/e2-ai.ts suggest W --jobs 4` runs Haiku
   through the claude CLI with spec 28's exact argv (`claudeCliArgs`:
   `claude -p --model haiku --output-format json --tools ""
   --no-session-persistence --system-prompt …`), on the owner's plan.
   - Each call carries 10 functions, with each function's source capped at
     80 lines. The prompt is in the script: built-in types only, `any` when
     unsure, JSON out.
   - 20 calls in 2 min 06 s. All 20 parsed on the first attempt, so no retry
     was needed. All 200 functions were answered.
3. **Static gate (§4.2-1).** `node tools/types/e2-ai.ts gate T W`. It
   inserts `/** @param {T} p */` before each function (same line, so line
   numbers do not move) in a copy of `T`, runs tsc, and rejects the function
   that owns each new diagnostic. Then it repeats until the diagnostic
   multiset does not grow (2 rounds).
   - A new diagnostic is attributed to the innermost annotated function
     that contains it. Failing that, to a `_fnN`/`fn#N` named on its line.
     Failing that, to the annotated signature that the message prints
     (`Type '(a1: Function) => …'`).
   - The first version of the script fell back to "every annotated function
     in the file". That rejected 82 functions for 11 diagnostics, because
     two diagnostics sat in RN's renderer modules, which hold many sampled
     functions. The signature match brought it to 5.
4. **Coverage.** `node tools/types/measure.ts W/TA`, the annotated,
   gate-passed tree.
5. **Truth (`M`).** There were two ground truths, both mechanical. No
   model judges a type.
   - **(a) RN's Flow-typed sources.** `node tools/types/e2-ai.ts truth T W`.
     A sampled function is matched when exactly one Flow-annotated
     definition with the same name and arity exists in
     `node_modules/react-native/Libraries` (754 names indexed). Then each
     AI type is compared with that parameter's Flow type.
   - **(b) Metro's factory signature for the module factories.**
     `node tools/types/e2-ai-factory-truth.ts <E2 root>`. The truth is
     `(global, require, importDefault, importAll, module, exports,
     dependencyMap)`, which is `object, Function, Function, Function,
     object, object, number[]`.
   - The comparison in both cases is `tools/types/type-kinds.ts`, a
     kind-level judge (number / string / boolean / function / array /
     object / any). A named type it cannot resolve (`PressEvent`,
     `TaskProvider`) is *unmeasurable*, never counted as right.
   - **ok** means the AI type is a supertype of the truth. **narrow** means
     they overlap but it is not a supertype. **wrong** means they are
     disjoint (§4.4's definition). `M_spec` counts wrong; `M_strict` counts
     narrow and wrong.
   - **The dynamic gate (§4.2-2) was not measured.** The `typeProbe` hook
     does not exist, and the lane was low-compute (no Hermes VM boot). So
     no type here is `ai-verified` in the §4.2 sense. The counts below are
     *static-pass*, which the sub-gate allows when the dynamic gate is not
     measured.

| Measure | Value |
|---|---|
| `any` positions in the sample | 391 (200 functions) |
| Haiku proposed a non-`any` type | 231 positions (59.1%); the rest abstained with `any` |
| static-pass | **223 positions = 57.0% of the `any` positions** (139 functions) |
| static rejection rate | **8 / 231 = 3.5%** (5 of 144 functions). The causes were 2 TS2339 (a shape too narrow for a later property read), 2 TS2322 (a callback typed with a parameter where the slot is `() => void`) and 1 TS2353 (`StyleSheet.create` argument typed `number[]`) |
| dynamic rejection rate | not measured (no probe) |
| `C` (§5.3), all bindings | 7.8% → **8.2%** (3,668 → 3,848 of 46,759). The sample is 200 of 2,772 eligible functions; if the same rate held for all of them, about +5 points (an extrapolation, not measured) |
| diagnostics after the gate | 1,124, unchanged by construction |
| `M`, Flow truth (a) | 17 functions matched, 20 positions, **13 measurable: ok 13, narrow 0, wrong 0** (7 unmeasurable: named Flow types) |
| `M`, factory truth (b) | 6 factories, 11 proposed, 9 static-pass: **ok 9, narrow 0, wrong 0** |
| `M` combined | **0 / 22 = 0%** (`M_spec` and `M_strict`); 95% upper bound about 13.6% |
| tokens, 200 functions | input 321,269 (40 uncached + 321,229 cache-creation, 0 cache reads), output 48,786. `total_cost_usd` as the CLI reports it is $0.0886 (on the plan, not billed) |
| **tokens per 1,000 functions** | **≈ 1.61M input + 0.24M output = 1.85M**. Spec 28's naming run was ~3.16M in and ~240k out for 327 one-function calls, about 10.4M per 1,000, so this is about 5.6× cheaper, because of 10 functions per call. Output tokens are about 4× the visible answer text, so the CLI's count includes hidden reasoning |

**Readability-tier verdict per AI sub-gate criterion.** No threshold was
changed.

| Criterion | Threshold | Measured | Verdict |
|---|---|---|---|
| share of sampled `any` positions typed | ≥ 25% verified, or static-pass when the dynamic gate is not measured | 57.0% static-pass | **pass** |
| static rejection rate | ≤ 50% | 3.5% | **pass** |
| misleading rate `M` | ≤ 5% where measurable (§4.4 target ≤ 2%) | 0 / 22 = 0%, 95% bound ≈ 14% | **pass on the point estimate; ≤ 2% not established** |
| tokens per 1,000 functions (record only) | against spec 28 | 1.85M vs about 10.4M | recorded |

**What GO means here, and what must come first.** Build `suggest-types` and
the static gate as an **opt-in readability tier**. Its JSDoc is labelled
`ai-suggested` with `verifiedBy: "static-only"`, and it stays *dimmed*
(§4.3) until `M` is established. Before the tier is shown undimmed:
- **A truth set of at least about 150 measurable positions.** That would
  bound `M ≤ 2%` at 95% if there are 0 wrong.
  - Route 1: map vendored modules to their RN source file (deps
    ownership + file), instead of matching by name and arity, which caught
    only 17 / 200 functions.
  - Route 2: resolve Flow type aliases in `type-kinds.ts`, which would
    recover the 7 unmeasurable rows.
- **Or the dynamic gate.** That means the `typeProbe` boot run (§4.2-2),
  which is the spec's own verification.

The static gate was cheap and selective. Its cost is one tsc over the tree
per round, 2 rounds at about 15–35 s each under load.

The kind judge (`tools/types/type-kinds.ts`) is unit-tested in
`tests/gate/tools/types-kinds.test.ts` and was mutation-checked with 30
mutants.

#### 12.7.1 Measuring `M` on a larger truth set (2026-12-14)

**Verdict for the undimmed tier: NO-GO.** `M ≤ 2%` is **not** established. On
307 measurable positions, 4 are wrong. That gives `M` = **1.30%**, but the
exact one-sided 95% upper bound (Clopper-Pearson) is **2.96%**. The
two-sided bound is 3.30%. However, `M ≤ 5%` *is* established at 95%, so the
spec's demotion line (§4.4, "above 5%") is cleared. The tier stays
**dimmed**, as §12.7 already said. No threshold was changed.

**Truth set: still mechanical, and no model judges a type.**
`tools/types/flow-truth.ts` (unit tests: `tests/gate/tools/types-flow-truth.test.ts`).
- **Module → source file.** The map comes from the D17d truth file
  (`tests/fixtures/bundles/rn-template-0.72/truth/deps-truth.json`, module
  id → Metro source path). That file describes a *rebuild*, so each module
  is checked by *name agreement*. Of the decompiled function names (Hermes
  `fn#` labels and createClass keys), at least half must occur as
  identifiers in the source file. Of the 150 modules that have such names,
  150 match their own id best, and none shifts.
  - A first check used string-literal overlap. It was too noisy: it
    rejected 27 sampled modules that were correctly mapped, and it was
    dropped.
- **Function → Flow definition.** The source file is parsed with
  `@babel/parser` (flow). Functions get the name Hermes would give them:
  the declaration or expression id, the variable/property/assignment
  target, the method key, or the class name for a constructor. A decompiled
  `value`/`get`/`set` is renamed to its createClass `key`. The pair must be
  **unique** in that file by name and arity (all parameters, or those before
  the first default or rest).
- **Flow type → kinds.** Resolution goes through local `type`/`opaque
  type` aliases (with their generic parameters as `mixed`), interfaces and
  classes (→ object), `import type` (incl. renames), `export type {…} from`
  re-exports and the `.js.flow` > `.android.js` > `.js` file order, and the
  function's and class's type parameters (→ `mixed`). It also handles
  `$ReadOnly/$Exact/$Shape`, `$Keys`, `$FlowFixMe` (→ `mixed`), and a
  14-entry table of React library types (`React.Node`, `Element`,
  `ComponentType`, …). `typeof` imports, `$Values`, indexed access and
  unknown names stay unmeasurable. The comparison is still `type-kinds.ts`
  at the kind level (§4.4 "wrong" = disjoint).
- **Re-measured on the original 200 functions:** 67 concrete positions
  (before: 13 + 9), 1 wrong.
- **Extended sample.** There were 300 more vendored functions. They were
  chosen by a seeded shuffle (1214) from the 419 not-yet-sampled
  functions whose truth is mappable and that have at least one parameter
  with a concrete (non-`mixed`) Flow kind. The same Haiku argv was used,
  10 per call, through
  `node tools/types/e2-ai.ts extend T ai ai2 <deps-truth> --max 300`, then
  `suggest ai2 --from 200`, then `gate T ai2`, then
  `truth2 T ai2 <deps-truth>`.
  - 30 calls, all parsed on the first try, in 2 min 59 s.
  - Tokens: input 481,652 (60 uncached + 481,592 cache-creation), output
    83,685. That is ≈ 1.89M per 1,000 functions, in line with §12.7.
- **The static gate over all 500** ran 3 rounds and rejected 9 functions
  (13 of 474 proposed positions = 2.7%). After the gate, 461 positions
  pass.

| Measure (static-pass positions) | rows | measurable | **concrete** | ok | narrow | wrong | `M_spec` | **95% upper (1-sided)** | `M_strict` (narrow+wrong) | 95% upper |
|---|---|---|---|---|---|---|---|---|---|---|
| all | 320 | 316 | **307** | 301 | 11 | **4** | **1.30%** | **2.96%** | 1.95% | 3.82% |
| Flow truth (module-mapped) | 311 | 307 | 298 | 292 | 11 | 4 | 1.34% | 3.05% | 2.01% | 3.94% |
| Metro factory truth | 9 | 9 | 9 | 9 | 0 | 0 | 0% | 28.3% | 0% | 28.3% |
| original 200 functions | 77 | 75 | 67 | 65 | 9 | 1 | 1.49% | 6.89% | 2.99% | 9.10% |
| extension 300 functions | 243 | 241 | 240 | 236 | 2 | 3 | 1.25% | 3.20% | 1.67% | 3.77% |

- **Concrete** excludes 9 positions whose source type is `mixed`/`any`/a
  type parameter. There any AI type is at worst "narrow", so they cannot
  be wrong. If they are included, the bound is 2.87%.
- The 307 positions come from 219 functions in 78 source files.
- Funnel of the 500 functions:
  - 182 had no proposal (all `any`).
  - 9 were rejected by the gate.
  - 60 have a non-Flow source (react, scheduler, promise, …).
  - 17 could not be paired uniquely.
  - 6 modules could not be verified (no function names).
  - 1 had no source path.

**Every wrong case.** All four are **pass-through parameters**: the value is
only forwarded to another call. That leaves no use the static gate could
contradict, and Haiku guessed instead of answering `any`.

| fn | function (source) | param | AI | source type (kinds) |
|---|---|---|---|---|
| #3218 | `FlatList.scrollToIndex` (`Libraries/Lists/FlatList.js`) | a1 | `number` | `{animated?: ?boolean, index: number, viewOffset?: number, viewPosition?: number, ...}` (object): body is `this._listRef.scrollToIndex(a1)` |
| #936 | `ExceptionsManager.reportFatalException` (`Libraries/Core/NativeExceptionsManager.js`) | a2 | `string` | `Array<StackFrame>` (array): body forwards `(a1, a2, a3)` to the native module |
| #937 | `ExceptionsManager.reportSoftException` (same file) | a2 | `string` | `Array<StackFrame>` (array): same shape as #936 |
| #3350 | `VirtualizedList._updateViewableItems` (`@react-native/virtualized-lists`) | a1 | `number` | `FrameMetricProps` (object): forwarded to `onUpdate(…)` callbacks inside a `forEach` |

**The 2 concrete "narrow" rows** are `unforkEvent(a1)`, where AI `object | null`
meets source `?AnimatedEvent | ?Function`, and `runAfterInteractions`, where
AI `object | null` meets `?Task` (a function or an object). The other 9 narrow
rows have a `mixed` source.

**What would establish `≤ 2%`.**
- If no further wrong cases appear, about 456 concrete positions are
  needed.
- At the observed 1.3%, about 1,030 positions with ≤ 13 wrong are needed.
  This app has only 119 more mappable functions, so a second truth app
  would be needed.
- The cheaper lever is the pattern: all 4 errors are pass-throughs. A
  rule that forces `any` for a parameter whose only uses are call
  arguments would have removed all four. It would need its own
  measurement, because it also drops correct pass-through types.
- Alternatively, the dynamic gate (§4.2-2) observes the forwarded values.

#### 12.7.2 The pass-through rule (2026-12-14, same data, no new model calls)

**Rule.** `tools/types/pass-through.ts`, unit tests in
`tests/gate/tools/types-pass-through.test.ts`. A parameter is
*pass-through* when every one of its uses is an argument of a call or
`new`. Uses through plain copies count too (`r4 = a1`, `const r = a1`, copy
chains in any order, and captures in closures). A pass-through parameter
keeps `any`, whatever the AI proposed. Any other use keeps the type: a
property access, an operator, a test, a return, a callee, a spread, an
object-literal value, an element index, or a read in a default initializer.
Unused parameters are not pass-through.
- The rule is applied as a post-processing step on the suggestions
  (`work/rules.json` `{"passThrough": true}`, read by `proposals()` in
  `e2-ai.ts`). The static gate and truth2 were then re-run on the same 500
  functions.

**Results.**

| Measure | without rule (§12.7.1) | with rule |
|---|---|---|
| static-pass positions / sampled `any` positions | 461 / 872 = **52.9%** | 347 / 872 = **39.8%** |
| concrete truth positions | 307 | 215 |
| wrong | 4 | **0** |
| `M_spec` (95% upper, 1-sided Clopper-Pearson) | 1.30% (2.96%) | **0% (1.38%)**; 2-sided 1.70% |
| `M_strict` (narrow + wrong) | 1.95% (3.82%) | 0.93% (2.90%) |
| Flow truth | 4 / 298 | 0 / 206, upper bound 1.44% |
| factory truth | 0 / 9 | 0 / 9, upper bound 28.3% |
| extension functions only | 3 / 240 | 0 / 168, upper bound 1.77% |

- **Coverage cost.** The rule removes 114 static-pass positions, a 24.7%
  relative drop in typed positions.
- Of the truth rows it removed:
  - 88 were **correct** (`ok`).
  - 4 were the wrong cases.
  - 5 were narrow against a `mixed` source.
  - 2 were unmeasurable.
- So the rule pays about 22 correct types per wrong one removed.

**Verdict.** On this data, `M ≤ 2%` is **established at 95%**: 0 / 215,
with a one-sided upper bound of 1.38%. The caveat is that the rule was
designed *after* seeing these four errors, on the same sample, so the
bound is optimistic. A held-out confirmation is needed before the tier is
shown undimmed: the 119 unused mappable functions of this app, or a second
truth app. That run costs about 12 Haiku calls. Until then the result is a
**conditional GO**: undimmed with the pass-through rule, pending held-out
confirmation.

Mutation check of `pass-through.ts`:
- 22 mutants in total.
- 17 were caught by the first tests.
- 5 survived and are now killed by the new "property names, object keys,
  copy chains in any order, defaults and methods" test:
  - property-name and object-key identifiers counted as reads
  - the alias fixpoint loop
  - method declarations
  - walking only the body. This fixed a real gap: default initializers
    were not counted as reads.

**Held-out confirmation (2026-12-15).** The pass-through rule was frozen at
e70c808d *before* this run, and nothing was changed after seeing the
results.
- **Sample.** The 119 remaining mappable vendored functions of this app,
  none of them used before (172 `any` positions). They were run with
  `extend T ai3 ai4 … --max 300`, then `suggest ai4 --from 500`, then
  `gate`, then `truth2`.
  - 12 Haiku calls, all parsed.
  - Tokens: input 191,959, output 35,158.
- **Gate.** Over the full 619 functions it ran 3 rounds. 369 of 1,044
  positions pass (35.3%, with the rule).
  - Round 1 found 26 new diagnostics, against 20 before.
  - The function-level attribution of those diagnostics also rejected a
    few functions from the first 500. That is why that subset shows 211
    concrete positions here instead of 215.

| Set | concrete | wrong | `M_spec` | 95% upper (1-sided) | `M_strict` | 95% upper |
|---|---|---|---|---|---|---|
| **held-out 119 functions** | **63** | **0** | 0% | **4.64%** | 0% | 4.64% |
| earlier 500 functions (re-gated) | 211 | 0 | 0% | 1.41% | 0.95% | 2.95% |
| **pooled** | **274** | **0** | 0% | **1.09%** | 0.73% | 2.28% |

**What the held-out run shows.**
- The held-out set has **no wrong case**. So the rule's 0-error result
  repeats on data it was not designed on.
- On the held-out set **alone, `M ≤ 2%` is not established.** With 63
  positions, the best possible one-sided bound is 4.64%. Getting it under
  2% would need at least 149 positions with 0 wrong, which is more than
  this app has left.
- The pooled bound of 1.09% **is** under 2%. But the pool contains the
  data the rule was designed from.
- **Verdict.** It stays a **conditional GO** for the undimmed tier with
  the pass-through rule. The rule is supported out of sample, but a clean
  ≤ 2% bound needs a second truth app: about 150 more concrete positions
  with 0 wrong.
