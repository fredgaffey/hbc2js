# 36 — string-array-decode: obfuscator string-array accessor → literal

Ladder §5.5 (hard row). Proposed catalogue row **R20** (not yet added; see §8).
Stage B, after `expr-rebuild`/`call-shape` (the accessor call must already be a
plain call expression), before `template-literal` and `var-naming`. Core:
`src/passes/string-array-decode/decoders.ts`; tests
`tests/gate/passes/string-array-decode-decoders.test.ts` (core, live) and
`tests/gate/passes/string-array-decode.test.ts` (acceptance, mostly skipped).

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

## 4. Match (to do — compute lane)

Per module: (a) the array function — a function whose body builds one array
literal of string constants, reassigns its own binding to a closure returning
it, and returns it; (b) the rotation IIFE — called with (a) and a numeric
literal, body exactly the `while/try/if(=== target) break else push(shift())
/ catch push(shift())` shape, check terms all `parseInt(<accessor>(<num>,
<string>?))` over the unshadowed global `parseInt`; (c) the accessor — offset
subtraction, the base64 alphabet constant, the RC4 key schedule (256/`%
256`), the cache object and head comparison at index 0. Every reference to
(a) and (c) must be a call with literal arguments or the prelude itself; any
other use (stored, passed, reassigned) refuses the family. Each site's
arguments must be literals after `expr-rebuild` folded the hex arithmetic.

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
