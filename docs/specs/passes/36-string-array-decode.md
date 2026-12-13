# 36 — string-array-decode: obfuscator string-array accessor → literal

Ladder §5.5 (hard row). Proposed catalogue row **R20** (not yet added; see §8).
Stage B, after `expr-rebuild`/`call-shape` (the accessor call must already be a
plain call expression), before `template-literal` and `var-naming`. Code:
`src/passes/string-array-decode/decoders.ts` (core) and `match.ts` (stage-B
matcher, section 4); tests `tests/gate/passes/string-array-decode-decoders.test.ts`
and `string-array-decode-match.test.ts` (live) and
`tests/gate/passes/string-array-decode.test.ts` (acceptance, mostly skipped).
Not registered.

## 1. Problem

`javascript-obfuscator`'s `stringArray` (our `.obf` variants, config in
`tests/fixtures/OBFUSCATION.md`) replaces every string literal by
`acc(0x1a8, '*a7L')`. Three pieces cooperate: an array function returning one
shared literal array; a rotation prelude IIFE that rotates the array
(`push(shift())`) inside `while (true) try { … }` until an arithmetic
expression of `parseInt(acc(i, k))` terms equals a constant; and the accessor,
which subtracts an offset, base64-decodes (lowercase-first alphabet, then
`%xx` + `decodeURIComponent`), RC4-decrypts with the per-call key, and caches
the result **by index only**, clearing the cache whenever the array's head
element differs from the last head it saw. The prelude's rotation is a side
effect the accessor depends on, and the cache semantics (stale entries across a
head-preserving rotation; a prelude-cached index ignoring a later key) are
observable. The literal cannot be matched; it must be computed.

## 2. Choice

**A whitelisted, pure re-implementation of the known decoder families**,
driven by a small structured description the matcher extracts:
`{ array: string[], offset, encoding: none|base64|rc4, rotation?: {check,
target} | {count} }` with `check` a tree of `num`/`neg`/`+ - * /`/
`parseInt(acc(i, k))`. `resolveStringArray` models one accessor instance
exactly (rotation state, index-keyed cache, head-change reset, try/catch
rotate-on-throw), searches at most two laps of rotations, then decodes each
call site. Nothing from the bundle runs; the only builtins used are
`parseInt`, `decodeURIComponent` and `String.fromCharCode` on our own data.
Work is bounded (array ≤ 65 536 entries, entry ≤ 1 MiB, ≤ 2n check
evaluations). The matcher's job is to prove the bytecode *is* that family
(§4); anything else is refused, and the call stays.

## 3. Rejected alternatives

- **`node:vm` sandbox over the decompiled prelude + accessor.** `vm` is
  explicitly not a security boundary (prototype escapes via host objects,
  `constructor.constructor`); hostile bundles are in scope (D13). It also needs
  a timeout for `while (true)` and reproduces whatever the decompiler got
  wrong in those functions. Rejected for in-process use.
- **Running the Hermes VM on the original bytecode** (instrumented, out of
  process). Faithful, but a new runtime dependency per platform for the core
  decompiler, plus a sandbox/supply-chain story for executing untrusted
  bytecode on the user's machine, plus picking the call to break on.
  Kept only as an **offline evidence oracle** (§6), never in the pass.
- **Matching literal-by-literal** (a table of known plaintexts). Impossible:
  keys and shuffles differ per generation run.

## 4. Match

`matchStringArray(stmts)` (`src/passes/string-array-decode/match.ts`, tests
`tests/gate/passes/string-array-decode-match.test.ts`) takes a whole module's
stage-B statements and returns the family plus its sites, or a refusal.

**Real shapes.** The layout differs by version, so the matcher reads values,
not statement layout. (a) The array function is the same at v94 and v99:
`function _fnN() { let _eN_0; function <name>() { return _eN_0; } _eN_0 =
["…", …]; r.<name> = <name>; return (0, r.<name>)(); }` (self-redefinition
via `globalThis`). (c) The accessor `_fnM(a1, a2)` starts `r = a1 - OFFSET`,
reads the array through `globalThis.<arrayName>`, keeps `{}` caches and the
head `list[0]` as properties on its own function object, and holds the
decoder: one nested closure with the base64 alphabet, `decodeURIComponent`
and the 256-entry RC4 schedule at v99, two sibling closures (base64, RC4) at
v94. (b) The rotation prelude is its own `while (true) try { while (true)
{ … if (chk === a2) return; arr.push(arr.shift()) /* via Reflect.apply */ } }
catch { arr.push(arr.shift()) }` function called `_fnK(r._arrayName, TARGET)`
at v99; at v94 hermesc inlines it into the global function, printed as a
`__state0` switch state machine inside one `try`, with the rotations in two
cases and the target in a register. In both, every `parseInt(acc(i, k))`
operand is a register loaded from a literal earlier in the function, and the
accessor reaches its users through `globalThis.<name>`, env slots (`_eN_M`)
and register copies (`r5 = _e0_0; r5(420, "FNb3")`).

**Method.** Roles first, structurally: exactly one array function (all
entries string literals) and one accessor (offset, empty cache object, `[0]`
head read, nested alphabet + `decodeURIComponent`; rc4 iff 256 appears under
it). Then each function is evaluated symbolically in source order: registers
by last write, `if` branches on copies (a branch ending in
return/throw/break/continue drops its writes; fall-through branches merge,
disagreement → unknown), env slots, `globalThis` properties and the
parameters of once-called local functions shared across functions, three
rounds so reads that precede their writes in tree order settle. An
`undefined` store to a slot or global is the emitter's hoisting initialiser,
not a second value. The check is the unique `if (<check> === <num>)` whose
side is an arithmetic tree over `parseInt(<accessor>(num, str))` and
numbers; its function must hold ≥ 2 rotations, all rotations in the module,
and a `try` with a catch. Sites are accessor calls with constant arguments
outside the role bodies, minus the check's own terms; non-constant calls are
reported as `unresolved`.

**Refusals** (`MatchRefusal`): `builtin-shadowed` (`parseInt`/`Reflect`
bound anywhere), `no-array-fn` (incl. a non-literal entry), `no-accessor`,
`accessor-shape` (never reads the array), `ambiguous` (two of anything),
`escape` (accessor/array function stored, passed, returned, reassigned to a
different value; the array touched outside the accessor and the prelude, or
anything but push/shift there), `rotation-shape`. Known limit, for the
integration step to close: register state inside loops is flat (no
loop-carried fixpoint), and `switch` cases run in order; correct for the
observed preludes, but the rewrite's `check` re-derives with the same
algorithm, so PL-06's cross-version evidence (§6.2) carries the weight.

## 5. Rewrite and check

A site `acc(i, k)` (or an alias `const x = acc` then `x(i, k)`) whose result
is `ok` becomes the string literal. `check` re-derives the family from
`before` independently and re-resolves; `after` must equal the substitution.
The array function, prelude and accessor are **left in place** (dead code is a
separate rung; removing the prelude changes no observable behaviour only if
nothing else reads the array, which this rung does not prove).

## 6. Evidence plan

1. Source level (done, live test): every committed `source.obf.js` carries
   the whitelisted rc4 family.
2. Bytecode shape at 84/94/96/98/99 for (a)–(c) on the `.obf` variants →
   catalogue row R20 (✅ needs ≥2 versions; 94 and 99 required).
3. Rotation agreement: the rotation found from the extracted family equals the
   one observed by running `source.obf.js`'s prelude out of process (Node,
   test-only, on our own fixture sources — never a bundle).
4. Count of decodable / refused sites over the hardened tier, by reason.

## 7. Refusals

Family-level: `array-too-large`, `rotation-no-match` (no rotation within two
laps; the real code would loop forever), `rotation-count-invalid`,
`key-missing` (empty rc4 key in the check — real code yields garbage, outside
the model), and any matcher shape mismatch (shadowed `parseInt`, accessor or
array escaping, non-literal entries). Site-level: `index-out-of-range`,
`decode-error` (invalid UTF-8 / undecodable), `key-missing`, `key-conflict`
(one index called with two keys and not cached by the prelude: the result
would depend on call order). Refused calls stay as written.

## 8. Ordering, catalogue, tests

PL-06 refuses the rung until row R20 is ✅ from §6.2; the pass is not
registered until then. Core tests synthesise inputs with the test file's own
reference encoders (base64 without padding, RC4 over UTF-16 code units) and a
transcribed `atob` loop as a differential oracle for padding/junk input.
