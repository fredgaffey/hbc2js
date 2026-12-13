# docs/BUGS.md triage, 2026-12-13

The 32 Open rows of docs/BUGS.md, re-checked on the land-1213 tree (after
the day's 19 merges). Each row was checked by reading the code it names and,
where that wasn't enough, by decompiling one small construct fixture with the
CLI and running the output under node. The three design notes below are for
the top three semantics rows that are still open.

Result: 2 rows resolved (spec 24 section 3.3 writer form; e2e leftover
pairing), so Open goes from 32 to 30 and Resolved from 111 to 113. Five rows
got a dated re-triage note in docs/BUGS.md. All other rows are still accurate
as written.

Kind: **sem** means wrong program output (or a stub where code should be).
**read** means correct but less readable. **met** means a metric, recall,
tooling or harness problem. Size: S is under a day for one worker, M is a
landing, L is several landings or blocked on something else.

## Ranked queue

| rank | row (docs/BUGS.md component) | kind | size | still accurate? / evidence | next step |
|---|---|---|---|---|---|
| 1 | G2 factory children hosted outside the factory (`src/cfg/env-graph.ts`) | sem (STUB `E_UNBOUND_IDENT`) | M | Open. Narrowed: the simple shape works. New fixture 930 (self-creating methods, each creating a child over its captured view) decompiles with the children inside `_mk<f>` and matches its expected output at v94/v99. | Note 2: minimise fn#11751 first |
| 2 | read-before-write `:copy` registers (sweep 2, not bisected) | sem (unconfirmed) | S to verify, M to fix | Open. Only locators on whole bundles, so it can't be checked in the low-compute lane. | Compute lane: disasm each locator. Each is either faithful (no write on that path) or a DIVERGENT repro. |
| 3 | `fn-naming` refusal keeps `.name` `_fnN` (captures-free-name) | sem (`.name` observable) | S-M | Open, **RED**: `tests/fixtures/pending/931-fn-name-captures-free-name` at v99 prints `_fn2 global-probe` for `probe global-probe`, and the arrow gives `_fn3`. | Note 1 |
| 4 | T6 hardened `39-destructuring-params.obf` / `51-default-params.obf` | sem | S | Probably fixed: both decompile to output equal to `expected.txt` at all five versions (passes default, under node). The trace/globals record has not been re-checked. | Compute lane: re-run T6 and move the row to Resolved if DIVERGENT is 0 |
| 5 | A-PROTO premise (`src/emit/iife-escape.ts`) | sem (premise) | S | Open as a premise. New fixture 932 (accessors on `Array.prototype` 0/1, fixture 79's shape) decompiles output-equal at v99. | Note 3 |
| 6 | `device time --runs` silent clamp (`src/device/device.ts:1420`) | met | S | Open: line 1420 still falls back to `DEFAULT_TIME_RUNS`. | Quick win: a `parseArgs` unit test, then reject the bad value |
| 7 | readability log tail order (`src/projdb/export.ts` `exportWriteEffect`) | met | S-M | Open: no `review-28-l3-log-tail-order` test exists. | Decide between option (a) and (b) in the row, then add the named test |
| 8 | `NewObjectWithBuffer` invisible to `semantic-walk.ts` | met (index recall) | M | Narrowed: `object-tables.ts` scans the buffers and objlit strings count as deps evidence. `semantic-walk.ts` and `screens`/`actions` still don't see them. | Add a `string-uses` role for buffer keys and values |
| 9 | `ProjectService.setName` on JSONL projects (`src/project/service.ts:526`) | met | M | Open: still throws `E_USAGE`. | |
| 10 | `d_status` readback (`src/projdb/project-read.ts`) | met | M | Open: no `d_status` table. | |
| 11 | object-literal register-generation residue | read | M | Open (code unchanged). | |
| 12 | yield forced-return nested cleanup (534 `nested`) | read | M | Open. | |
| 13 | F25-2 generator provenance | read (robustness) | M | Open, `func.sameFrame` anchor unchanged. | |
| 14 | compare-chain switches | read | L | Open, narrowed twice today (switch-1213, switch2-1213). | |
| 15 | yield-loop multi-tail / R-YL2-4 | read | L | Open. | |
| 16 | points-to export-side widening | met | M | Open. | |
| 17 | call-shape clean-function floor 70.3% vs 90% | met | M | Open (sweep tier, never bisected). | `--no-pass` bisect (compute) |
| 18 | pipeline-speed ratio > 12x | met (perf) | M | Open. | Profile (compute) |
| 19 | e2e register-reuse normalisation (`src/harness/roundtrip.ts`) | met (harness) | M-L | Open. | |
| 20 | private-field `GetOwnPrivateBySym` bucket | met (round-trip shape) | L | Open. | |
| 21 | `diff:LoadFromEnvironment(imm)` / fixture 75 | met (round-trip shape) | L | Open, decision first. | |
| 22-29 | deps rows: hop-two candidates, coverage floor, overlay peer installs, exports-less entry, embedded copies (x2), forks, material-top-tabs module ownership | met (deps) | L | Open. All but the builder rows wait on the full path-bearing DB rebuild or on a new truth app. | Deps lane |
| 30 | Metro RAM bundle axis | met (upstream) | n/a | Open. An upstream toolchain finding, already pinned by `build-axes.test.ts`. | Candidate for `wontfix` |
| - | spec 24 section 3.3 `classdecl` writer form | read | - | **Resolved**: section 3.3 reworded to the expression form in this commit. | |
| - | e2e `diff:param-count` leftover pairing | met | - | **Resolved** by 08081571, pinned by `tests/gate/tools/e2e-roundtrip-pairing.test.ts`. The bucket re-measure is left to the next corpus run. | |

## Design note 1: `.name` for a function whose body reads another binding of its name

**Where.** `src/passes/fn-naming` refusal `captures-free-name` (spec 05
section 4). This is the only refusal class left after fnname-1213.

**Problem.** In `{ probe: function () { return probe; } }` the function's
`.name` is `"probe"` by SetFunctionName, and its body reads the *global*
`probe`. Writing the expression as `function probe() {...}` would bind `probe`
inside the body to the function itself, so the pass refuses. The emitted
expression then stays anonymous-with-placeholder (`function _fn2() {...}`), and
`.name` is wrong.

**Fix.** Add a new stage-B rewrite class that sets the name without binding it.
When the refused function value is (a) the value of a non-computed data
property in an object literal, or (b) the right-hand side of a variable
initializer, emit it **anonymous** in that position. Then SetFunctionName gives
it the key or the binding name. For (a) the key must equal the recovered name.
For (b) the binding must be a fresh `let`/`const`/`var` whose name equals the
recovered name, and in that case the body's free name is a different binding
by construction. Arrow functions take the same route. When neither position
holds (for example the value is stored into a register first), fall back to
`({ [name]: function () {...} })[name]` only if the name is a valid
IdentifierName, which `.name` also accepts. Otherwise keep refusing.

**Soundness.** An anonymous function expression adds no binding to its own
scope, so every identifier the body reads resolves exactly as it did before.
That is the property the refusal protects. SetFunctionName runs only for
anonymous function definitions in those syntactic positions (ES2023 13.2.5.5
PropertyDefinitionEvaluation, 14.3.1.2 for lexical/var initialisers). It
assigns `.name`, which is the observable value we want. It writes no other
property and changes no other binding. Checker: the rewritten node is
anonymous, its parent is one of the accepted positions, and the key or binding
text equals the recovered name.

**Fixture.** `tests/fixtures/pending/931-fn-name-captures-free-name`: object
property over a global, object property over an outer local, and an arrow.
Expected output is `probe global-probe` / `step 42` / `probe global-probe!`.
It is RED today at v99 with `_fn2` and `_fn3`. It is staged in `pending/`
because a RED construct would fail the gate's T2. The fix moves it into
`constructs/`.

**Acceptance.** The todo `note 1` in `tests/gate/docs/bugs-triage-1213.test.ts`
and T2 PASS at v84-v99 with `--passes on`.

## Design note 2: G2 factory children whose view environment has a foreign owner

**Where.** `src/cfg/env-graph.ts` G2 factory construction (the block at "G2:
self-created closures become factories") and `closureEnvOf` for closures
created inside a factory. Placement happens in `src/emit/index.ts`.

**Problem (narrowed today).** Fixture 930 shows that a child the factory
creates over `GetParentEnvironment 0` is already hosted correctly when the
captured environment's owner is the function being inlined (`wrap` in fixture
440). In react-navigation fn#11751, the captured environment (env 2779) is
owned by fn#7451. That is one of the factory's *creators*, but the child's
`closureEnvOf` resolves to "copy 0's env" and not to the factory's view
`_c11751`. So the child is declared in fn#7451, and the factory body can't name
it.

**Fix.** For every closure `g` created at a site inside a G2 factory `f` whose
environment operand is `f`'s own captured view (`GetParentEnvironment 0` with
no intervening `CreateEnvironment` in `f`), set `closureEnvOf(g)` to `f`'s view
node and not to any concrete copy. That makes `g` hosted inside `_mk<f>` and
reading through `_c<f>`. If `g` is also created elsewhere over a concrete
environment, `g` becomes a copied function and must go through the existing
copy/factory machinery itself. Refuse (keep the stub) when that recursion
doesn't close.

**Soundness.** Inside a factory body every instance of `f` sees exactly one
captured environment, the view `_c<f>` the factory was called with. A closure
created over that operand captures that same instance at runtime. Binding it
to the view therefore names the instance the bytecode uses, for every creation
context. The current behaviour binds it to the instance copy 0 happens to see,
and that is wrong for every other context.

**Fixture.** `tests/fixtures/constructs/930-g2-factory-child-over-view` is the
green control (it must stay T2 PASS). The RED repro still has to be minimised
from `hbc2js disasm react-navigation-example.hbc --function 11751` and its
creators 7451/7454, in the compute lane. The source must reproduce a creator
that owns the captured environment while not being lexically the factory's
parent. A likely shape is a function created from two different sibling
methods of one object, where one of them is inlined into the other. Number it
933 in this range.

**Acceptance.** Todo `note 2`, plus react-navigation's `STUB:E_UNBOUND_IDENT`
count for fn#14082-14086 at 0.

## Design note 3: A-PROTO, restrict the fresh-base store move

**Where.** `src/emit/iife-escape.ts` (`analyseEscapes`) and its caller
`src/emit/iife-group.ts`. Spec 27 section 9.5.

**Problem.** Moving `n[k] = v` past another statement assumes that no accessor
for `k` exists on `Array.prototype`/`Object.prototype`. If one does, `[[Set]]`
runs user code, and that code can observe the statements it was moved past.

**Fix (cheap, sound).** Keep F1-F5, and only let a fresh-base member store
commute with a statement whose effect no user code can observe at that point.
That means a write to a plain local, or to an environment slot of an
environment that no closure created *before* the store can reach. Every
statement a fixture-79 group moves already has that form (closure creation and
the slot store of the environment it is grouped with). So the measured
behaviour (section 9.6: 0 groups on react-navigation, fixture 79 wrapped at
v98/v99) should not change. An alternative is to print the store as a define:
the source of these stores is `PutOwnByIndex`/`PutNewOwnById`, which are
DEFINE operations and never call an accessor. If `src/emit/lower.ts` prints them
as `[[Set]]` assignments, that is a separate, real divergence, and it should be
checked first.

**Soundness.** An accessor can observe only state it can reach: globals,
objects passed to it (the base and the value), and closures stored in those.
A local is unreachable. An environment slot is reachable only through a closure
over that environment. If no such closure exists before the store, the store
and the slot write commute, whatever the accessor does. If the accessor
throws, the function aborts before any later read of the local or the slot, so
the swap is still unobservable.

**Fixture.** `tests/fixtures/constructs/932-iife-fresh-array-proto-setter`
installs accessors for `0` and `1` on `Array.prototype` and runs fixture 79's
`pair`, with a setter that calls every closure it can reach. Expected output is
`7`, `11`, `seen=` (the literal's elements are defined, so the setter never
runs). It is output-equal at v99 today and pins the boundary.

**Acceptance.** Todo `note 3`: fixture 79 is still wrapped and fixture 932 is
T2 PASS at all versions.
