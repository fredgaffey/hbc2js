// docs/specs/passes/16-destructure.md — M5 rung 16. Unit tests on hand-built
// ASTs (positives: direct-commit array, staged-commit array with a default
// object property, object rest; negatives: a 2-arg `copyDataProperties`
// (spread-rest's own shape), a `__pc`-tracked run, a plain-reads-only object
// run; a mutation the `check` must reject) plus fixture-level, rung-owned
// assertions on 37/38/39 (the consolidation notes §B item 7: no exact-output
// comparison against a shared fixture's whole decompiled text — every
// fixture assertion below is a structural/regex check on the rung's own
// effect, never a literal-string template).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decompile } from "../../../src/decompile.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { printProgram } from "../../../src/emit/print.ts";
import { check, freeLabelRefs } from "../../../src/passes/destructure/check.ts";
import { destructure } from "../../../src/passes/destructure/index.ts";
import { match, type ArrayPatternSite } from "../../../src/passes/destructure/match.ts";
import { liveOnEntry } from "../../../src/passes/ast.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { runRung, snapshotBefore } from "../../support/rung.ts";

// ---------------------------------------------------------------------------
// Hand-built-AST helpers — the real idiom (spec §2).
// ---------------------------------------------------------------------------

const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const UNDEF = lit("undefined");
const call = (callee: string, args: readonly Expr[]): Expr => ({ k: "call", callee: id(callee), args });
const asg = (target: Expr, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target, value } });
const mem = (obj: Expr, i: number): Expr => ({ k: "member", obj, prop: lit(String(i)), computed: true });
const brk = (label: string): Stmt => ({ k: "break", label });
const ifBreak = (test: Expr, label: string): Stmt => ({ k: "if", test, then: [brk(label)], else: [] });
const labeled = (label: string, body: readonly Stmt[]): Stmt => ({ k: "labeled", label, body });
const ret = (arg: Expr): Stmt => ({ k: "return", arg });
const ctx = { functionIndex: 0 } as PassContext;

/** `firstTwo([p, q]) { return p + ":" + q; }` — direct commit, no defaults,
 *  no holes, no rest (spec §2.1(a), the observed `37` shape). */
function firstTwoBody(): readonly Stmt[] {
  const L0 = labeled("L0", [
    asg(id("r6"), UNDEF),
    asg(id("__t"), call("__hbc_iterBegin", [id("a1")])),
    asg(id("r0"), mem(id("__t"), 0)),
    asg(id("r4"), mem(id("__t"), 1)),
    asg(id("__t"), call("__hbc_iterNext", [id("r0"), id("r4")])),
    asg(id("r1"), mem(id("__t"), 0)),
    asg(id("r0"), mem(id("__t"), 1)),
    asg(id("r3"), { k: "bin", op: "===", left: id("r0"), right: id("r6") }),
    asg(id("r2"), UNDEF),
    ifBreak(id("r3"), "L0"),
    asg(id("r2"), id("r1")),
    brk("L0"),
  ]);
  const L1 = labeled("L1", [
    asg(id("r1"), UNDEF),
    ifBreak(id("r3"), "L1"),
    asg(id("__t"), call("__hbc_iterNext", [id("r0"), id("r4")])),
    asg(id("r5"), mem(id("__t"), 0)),
    asg(id("r0"), mem(id("__t"), 1)),
    asg(id("r4"), id("r0")),
    asg(id("r4"), { k: "bin", op: "===", left: id("r4"), right: id("r6") }),
    asg(id("r1"), UNDEF),
    asg(id("r3"), id("r4")),
    ifBreak(id("r4"), "L1"),
    asg(id("r1"), id("r5")),
    asg(id("r3"), id("r4")),
    brk("L1"),
  ]);
  const L2 = labeled("L2", [ifBreak(id("r3"), "L2"), { k: "expr", expr: call("__hbc_iterClose", [id("r0"), lit("false")]) }, brk("L2")]);
  const tail = asg(id("r0"), { k: "bin", op: "+", left: { k: "bin", op: "+", left: id("r2"), right: lit('":"') }, right: id("r1") });
  return [L0, L1, L2, tail, ret(id("r0"))];
}

/** `greet({ name, greeting = 'Hello' } = {}) { ... }` — one plain read then
 *  a defaulted property, both off the same `rSrc` (spec §2.5, `38`'s real
 *  shape). `rSrc` reuses its own register as the guarded property's target,
 *  the source-clobbered exception (§4 precondition 9). */
function greetBody(): readonly Stmt[] {
  const L1 = labeled("L1", [asg(id("r1"), { k: "member", obj: id("r2"), prop: lit('"name"'), computed: false }), asg(id("r2"), { k: "member", obj: id("r2"), prop: lit('"greeting"'), computed: false }), ifBreak({ k: "bin", op: "!==", left: id("r2"), right: id("r3") }, "L1"), asg(id("r2"), id("r0")), brk("L1")]);
  const tail = asg(id("r1"), { k: "bin", op: "+", left: { k: "bin", op: "+", left: id("r2"), right: lit('", "') }, right: id("r1") });
  return [{ k: "expr", expr: { k: "assign", target: id("r0"), value: lit('"Hello"') } }, L1, tail, ret(id("r1"))];
}

/** `[a = 0] = a1` — one defaulted array element, prologue-fused (§2.2's
 *  2-level nesting for element 0: no earlier element to early-skip for, so
 *  `Ld`/`Ls` collapse into one block; `sumPair`'s real element-0 shape, minus
 *  the second, chained element — that combination is covered by the
 *  fixture-level tests below). */
function oneDefaultArrayBody(): readonly Stmt[] {
  const L2 = labeled("L2", [
    asg(id("__t"), call("__hbc_iterBegin", [id("a1")])),
    asg(id("r0"), mem(id("__t"), 0)),
    asg(id("r4"), mem(id("__t"), 1)),
    asg(id("__t"), call("__hbc_iterNext", [id("r0"), id("r4")])),
    asg(id("r1"), mem(id("__t"), 0)),
    asg(id("r0"), mem(id("__t"), 1)),
    asg(id("r3"), { k: "bin", op: "===", left: id("r0"), right: id("r6") }),
    ifBreak(id("r3"), "L2"),
    ifBreak({ k: "bin", op: "!==", left: id("r1"), right: id("r6") }, "L1"),
    brk("L2"),
  ]);
  const L1 = labeled("L1", [L2, asg(id("r1"), lit("0")), brk("L1")]);
  const L3 = labeled("L3", [ifBreak(id("r3"), "L3"), { k: "expr", expr: call("__hbc_iterClose", [id("r0"), lit("false")]) }, brk("L3")]);
  return [asg(id("r6"), UNDEF), L1, L3, ret(id("r1"))];
}

/** `{ x, ...others } = src` — object rest, the 3-arg `copyDataProperties`
 *  form this rung owns (2-arg is `spread-rest`'s object spread, spec §7). */
function objectRestBody(): readonly Stmt[] {
  return [asg(id("r2"), { k: "member", obj: id("r5"), prop: lit('"x"'), computed: false }), asg(id("r4"), { k: "object", props: [] }), asg({ k: "member", obj: id("r4"), prop: lit('"x"'), computed: false }, lit("0")), asg(id("r6"), call("__hbc_b_copyDataProperties", [{ k: "object", props: [] }, id("r5"), id("r4")])), ret(id("r2"))];
}

/** `skipMiddle(xs) { let a, c; [a, , c] = xs; return a + ':' + c; }` — a
 *  middle hole (§2.3, BUGS.md 2026-09-02), staged-commit throughout:
 *  transcribed verbatim (register names included) from the real v94 lowering
 *  of `65-destructure-hole-rest`'s `skipMiddle`, measured with `--no-pass
 *  var-naming --no-pass fn-naming --no-pass destructure`. `L1` (the middle
 *  position) stages its own value into `r5` but is never committed by `L2`
 *  (which resets `r5` fresh instead of reading it) — the elision. `L3`, the
 *  close block, carries the *final* position's commit at its own head
 *  (`r3 = r5;`), the shape that previously had no fixture (`firstTwo`'s last
 *  element always committed directly inside its own block). */
function skipMiddleBody(): readonly Stmt[] {
  const L0 = labeled("L0", [
    asg(id("r8"), UNDEF),
    asg(id("r4"), UNDEF),
    asg(id("r3"), UNDEF),
    asg(id("__t"), call("__hbc_iterBegin", [id("a1")])),
    asg(id("r1"), mem(id("__t"), 0)),
    asg(id("r6"), mem(id("__t"), 1)),
    asg(id("r5"), UNDEF),
    asg(id("__t"), call("__hbc_iterNext", [id("r1"), id("r6")])),
    asg(id("r7"), mem(id("__t"), 0)),
    asg(id("r1"), mem(id("__t"), 1)),
    asg(id("r9"), { k: "bin", op: "===", left: id("r1"), right: id("r8") }),
    asg(id("r2"), id("r9")),
    ifBreak(id("r9"), "L0"),
    asg(id("r5"), id("r7")),
    brk("L0"),
  ]);
  // L1: the elided middle position -- stages `r5` but the value is never
  // read by L2 (dead: §2.3's "no following commit read").
  const L1 = labeled("L1", [
    asg(id("r4"), id("r5")), // commit of L0's own stage into 'a's real register
    asg(id("r5"), UNDEF),
    asg(id("r7"), id("r2")), // §2.6 flag-copy before the early guard
    ifBreak(id("r7"), "L1"),
    asg(id("__t"), call("__hbc_iterNext", [id("r1"), id("r6")])),
    asg(id("r7"), mem(id("__t"), 0)),
    asg(id("r1"), mem(id("__t"), 1)),
    asg(id("r9"), id("r1")),
    asg(id("r9"), { k: "bin", op: "===", left: id("r9"), right: id("r8") }),
    asg(id("r2"), id("r9")),
    ifBreak(id("r9"), "L1"),
    asg(id("r5"), id("r7")), // hole's own raw value, staged, never committed
    brk("L1"),
  ]);
  const L2 = labeled("L2", [
    asg(id("r5"), UNDEF),
    asg(id("r7"), id("r2")),
    ifBreak(id("r7"), "L2"),
    asg(id("__t"), call("__hbc_iterNext", [id("r1"), id("r6")])),
    asg(id("r6"), mem(id("__t"), 0)),
    asg(id("r1"), mem(id("__t"), 1)),
    asg(id("r7"), id("r1")),
    asg(id("r7"), { k: "bin", op: "===", left: id("r7"), right: id("r8") }),
    asg(id("r2"), id("r7")),
    ifBreak(id("r7"), "L2"),
    asg(id("r5"), id("r6")),
    brk("L2"),
  ]);
  const L3 = labeled("L3", [
    asg(id("r3"), id("r5")), // close block carries the final position's commit
    asg(id("r5"), id("r2")),
    ifBreak(id("r5"), "L3"),
    { k: "expr", expr: call("__hbc_iterClose", [id("r1"), lit("false")]) },
    brk("L3"),
  ]);
  const tail1 = asg(id("r5"), id("r4"));
  const tail2 = asg(id("r4"), { k: "bin", op: "+", left: id("r5"), right: lit('":"') });
  const tail3 = asg(id("r3"), { k: "bin", op: "+", left: id("r4"), right: id("r3") });
  return [L0, L1, L2, L3, tail1, tail2, tail3, ret(id("r3"))];
}

// ---------------------------------------------------------------------------
// Positives.
// ---------------------------------------------------------------------------

test("destructure: direct-commit array pattern -> [r2, r1] = a1", () => {
  const body = firstTwoBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  assert.equal(rewritten.length, 3); // one destructure stmt + tail + return
  const stmt = rewritten[0]!;
  assert.equal(stmt.k, "expr");
  assert.equal((stmt as Extract<Stmt, { k: "expr" }>).expr.k, "destructure");
  const printed = printProgram(rewritten);
  assert.match(printed, /\[r2, r1\] = a1;/);
  const res = check(body, rewritten, { ...ctx, fnBody: body });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test("destructure: object pattern with a leading plain read and a defaulted property", () => {
  const body = greetBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  const printed = printProgram(rewritten);
  assert.match(printed, /\(\{name: r1, greeting: r2 = r0\} = r2\);/);
  const res = check(body, rewritten, { ...ctx, fnBody: body });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test("destructure: array pattern with a per-element default (BUGS 2026-09-02) -> [r1 = 0] = a1", () => {
  const body = oneDefaultArrayBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  const printed = printProgram(rewritten);
  assert.match(printed, /\[r1 = 0\] = a1;/);
  const res = check(body, rewritten, { ...ctx, fnBody: body });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test("destructure: object rest (3-arg copyDataProperties)", () => {
  const body = objectRestBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  const printed = printProgram(rewritten);
  assert.match(printed, /\.\.\.r6/);
  const res = check(body, rewritten, { ...ctx, fnBody: body });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test("destructure: array pattern with a middle hole (BUGS 2026-09-02) -> [r4, , r3] = a1", () => {
  const body = skipMiddleBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  const printed = printProgram(rewritten);
  assert.match(printed, /\[r4, , r3\] = a1;/);
  const res = check(body, rewritten, { ...ctx, fnBody: body });
  assert.equal(res.ok, true, JSON.stringify(res));
});

// ---------------------------------------------------------------------------
// Negatives.
// ---------------------------------------------------------------------------

test("destructure: refuses a 2-arg copyDataProperties (spread-rest's object spread)", () => {
  const body: readonly Stmt[] = [asg(id("r6"), call("__hbc_b_copyDataProperties", [{ k: "object", props: [] }, id("r5")])), ret(id("r6"))];
  assert.equal(match(body, { ...ctx, fnBody: body }), null);
});

test("destructure: refuses a run containing a __pc write (pc-tracked-region)", () => {
  const body = firstTwoBody().slice();
  const L0 = body[0] as Extract<Stmt, { k: "labeled" }>;
  const withPc = { ...L0, body: [asg(id("__pc"), lit("0")), ...L0.body] };
  const patched = [withPc, ...body.slice(1)];
  // §8.1 R1: the store is observable here — the run sits inside a try.
  const fn: Stmt[] = [{ k: "try", block: patched, param: "e", handler: [] } as Stmt];
  assert.equal(match(patched, { ...ctx, fnBody: fn }), null);
});

test("destructure: inert __pc stores (no enclosing try, every try has an entry store) are ignored (spec 16 §8.1 R1)", () => {
  const body = firstTwoBody().slice();
  const L0 = body[0] as Extract<Stmt, { k: "labeled" }>;
  const patched = [{ ...L0, body: [asg(id("__pc"), lit("0")), ...L0.body] }, ...body.slice(1)];
  assert.notEqual(match(patched, { ...ctx, fnBody: patched }), null);
  // A try elsewhere without an entry store could observe the run's store: refuse.
  const fn: Stmt[] = [...patched, { k: "try", block: [], param: "e", handler: [] } as Stmt];
  assert.equal(match(patched, { ...ctx, fnBody: fn }), null);
});

test("destructure: refuses a plain-reads-only object run (no default, no rest)", () => {
  const body: readonly Stmt[] = [asg(id("r1"), { k: "member", obj: id("r5"), prop: lit('"x"'), computed: false }), asg(id("r2"), { k: "member", obj: id("r5"), prop: lit('"y"'), computed: false }), ret(id("r1"))];
  assert.equal(match(body, { ...ctx, fnBody: body }), null);
});

test("destructure: check rejects a mutated rewrite (wrong element order)", () => {
  const body = firstTwoBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  const stmt = rewritten[0] as Extract<Stmt, { k: "expr" }>;
  const d = stmt.expr as Extract<Expr, { k: "destructure" }>;
  const pattern = d.pattern as Extract<typeof d.pattern, { k: "parr" }>;
  const swapped = { ...d, pattern: { ...pattern, elements: [...pattern.elements].reverse() } };
  const mutated = [{ ...stmt, expr: swapped }, ...rewritten.slice(1)];
  const res = check(body, mutated, { ...ctx, fnBody: body });
  assert.equal(res.ok, false);
});

test("destructure: check rejects a mutated rewrite (wrong array-element default)", () => {
  const body = oneDefaultArrayBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  const idx = rewritten.findIndex((s) => s.k === "expr" && s.expr.k === "destructure");
  const stmt = rewritten[idx] as Extract<Stmt, { k: "expr" }>;
  const d = stmt.expr as Extract<Expr, { k: "destructure" }>;
  const pattern = d.pattern as Extract<typeof d.pattern, { k: "parr" }>;
  const elements = pattern.elements.map((e) => (e.k === "pel" && e.init !== undefined ? { ...e, init: lit("99") } : e));
  const mutated = rewritten.map((s, i) => (i === idx ? { ...stmt, expr: { ...d, pattern: { ...pattern, elements } } } : s));
  const res = check(body, mutated, { ...ctx, fnBody: body });
  assert.equal(res.ok, false);
});

test("destructure: check rejects a mutated rewrite (wrong object key)", () => {
  const body = greetBody();
  const m = match(body, { ...ctx, fnBody: body });
  assert.notEqual(m, null);
  const rewritten = destructure.rewrite(m!, ctx);
  const idx = rewritten.findIndex((s) => s.k === "expr" && s.expr.k === "destructure");
  const stmt = rewritten[idx] as Extract<Stmt, { k: "expr" }>;
  const d = stmt.expr as Extract<Expr, { k: "destructure" }>;
  const pattern = d.pattern as Extract<typeof d.pattern, { k: "pobj" }>;
  const props = pattern.props.map((p) => (p.key === "name" ? { ...p, key: "wrongKey" } : p));
  const mutated = rewritten.map((s, i) => (i === idx ? { ...stmt, expr: { ...d, pattern: { ...pattern, props } } } : s));
  const res = check(body, mutated, { ...ctx, fnBody: body });
  assert.equal(res.ok, false);
});

// ---------------------------------------------------------------------------
// Fixture-level, rung-owned assertions (no exact-output comparison).
// ---------------------------------------------------------------------------

function decompileFixture(name: string, version: string): string {
  const hbc = join(repoRoot(), "tests/fixtures/constructs", name, `${version}.hbc`);
  return decompile(readFileSync(hbc)).code;
}

for (const version of ["v94", "v99"]) {
  test(`destructure: 37-destructuring-array (${version}) — firstTwo becomes a destructuring assignment`, () => {
    const code = decompileFixture("37-destructuring-array", version);
    assert.match(code, /\[\w+, \w+\] = \w+;/);
  });

  test(`destructure: 38-destructuring-object (${version}) — greet becomes a destructuring assignment`, () => {
    const code = decompileFixture("38-destructuring-object", version);
    // Rung-owned: the object pattern appears (`greeting: … = …` renamed
    // property with its default folded in) and the per-property `GetById`
    // fan-out it replaced is gone from that function — never an assertion
    // on the *whole* file's text, and tolerant of `fn-naming`'s own (pre-
    // existing, unrelated) orphan-naming gap at v99 (docs/BUGS.md).
    assert.match(code, /\(\{name: \w+, greeting: \w+ = [^,}]+\} = \w+\);/);
  });

  test(`destructure: 39-destructuring-params (${version}) — makeUser becomes a destructuring assignment`, () => {
    const code = decompileFixture("39-destructuring-params", version);
    // docs/specs/passes/31-array-literal.md: `array-literal` (registered
    // before `var-naming`, well before this fixture's naming settles) now
    // folds the `tags` default's `new Array(0)` into `[]` before this rung
    // ever sees it — the default's shape is otherwise unaffected.
    assert.match(code, /\(\{id: \w+, name: \w+ = .*?, tags: \w+ = \[\]\} = \w+\);/);
  });
}

// BUGS.md 2026-09-02: `sumPair([a = 0, b = 0] = [])`'s array-pattern
// per-element defaults. v84/v94/v96 lower the pattern straight-line (no
// `__pc`/try region — §6's "Abrupt completion" note, `= 0` cannot throw) so
// the matcher now accepts it; v98/v99 wrap the same pattern in a `try`/
// `catch` region instead (measured directly — the matcher's own
// `pc-tracked-region` precondition already refuses it, correctly: this is a
// refusal, not a mis-rewrite, and stays a refusal until batch-4 `try-clean`,
// §8 Q1).
for (const version of ["v84", "v94", "v96"]) {
  test(`destructure: 39-destructuring-params (${version}) — sumPair gets per-element array defaults`, () => {
    const code = decompileFixture("39-destructuring-params", version);
    assert.match(code, /\[\w+ = 0, \w+ = 0\] = \w+;/);
    // The helper *definition* (`function __hbc_iterBegin(src) { ... }`)
    // always prints; only a *call site* (`= __hbc_iterBegin(`) would mean a
    // raw, unrewritten site survived.
    assert.doesNotMatch(code, /= __hbc_iterBegin\(/);
  });
}
for (const version of ["v98", "v99"]) {
  test(`destructure: 39-destructuring-params (${version}) — sumPair's shared-close defaults are recovered (spec 16 section 8.11)`, () => {
    const code = decompileFixture("39-destructuring-params", version);
    assert.doesNotMatch(code, /= __hbc_iterBegin\(/);
  });
}

// BUGS.md 2026-09-02, "still open" part: a hole-by-shape and array rest at
// a function-body-scope site (not `pc-tracked-region`). Measured directly
// (`65-destructure-hole-rest`, `--no-pass var-naming --no-pass fn-naming
// --no-pass destructure` at every version): `skipMiddle`'s `[a, , c] = xs;`
// middle hole lowers straight-line (no `__pc`/try) at v84/v94/v96 -- the
// matcher now accepts it. v98/v99 lower the *same* hole through a
// genuinely different shape (an early-guard flag copy PLUS an `rNextFn`
// alias copy feeding the `iterNext` call directly, never observed on any
// previously-measured fixture) that this rung does not parse; the site
// stays refused (`broken-threading`), not mis-rewritten. `headAndTail`'s
// `[h, ...t] = xs;` rest is refused at *every* version, including function-
// body scope: the append loop's own `try`/`catch` (§2.4) is inherent to the
// rest lowering itself, not a top-level-only artifact of the module
// wrapper's exception machinery as §8 Q1 originally framed it -- confirmed
// by grepping `__pc` inside `headAndTail`'s own printed body at all five
// versions (13 occurrences at v84/v94/v96, 3 at v98/v99, zero of which is
// ever absent). `docs/lowering/destructuring.md` and the BUGS row record
// both measurements.
for (const version of ["v84", "v94", "v96"]) {
  test(`destructure: 65-destructure-hole-rest (${version}) — skipMiddle's middle hole is preserved`, () => {
    const code = decompileFixture("65-destructure-hole-rest", version);
    assert.match(code, /\[\w+, , \w+\] = \w+;/);
  });
}
// destr-1130: the v98/v99 shape (a discarded `__t[0];` step block, no stage
// register) is now recognised (`parseHoleBlock`), so the hole is recovered
// there too.
for (const version of ["v98", "v99"]) {
  test(`destructure: 65-destructure-hole-rest (${version}) — skipMiddle's hole is recovered (discarded-value hole block)`, () => {
    const code = decompileFixture("65-destructure-hole-rest", version);
    assert.match(code, /\[\w+, , \w+\] = \w+;/);
    assert.doesNotMatch(code, /= __hbc_iterBegin\(/); // destr2-1130: headAndTail's rest is recovered too
  });
}
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 65-destructure-hole-rest (${version}) — headAndTail's rest is recovered with its pc-tracked region (spec 16 §8.1)`, () => {
    const code = decompileFixture("65-destructure-hole-rest", version);
    // destr2-1130: previously refused (pc-tracked-region); the append's
    // try region is the standard close-on-abrupt-completion protocol.
    assert.match(code, /\[\w+, \.\.\.\w+\] = \w+;/);
    assert.doesNotMatch(code, /= __hbc_iterBegin\(/);
  });
}

// BUGS.md 2026-09-02, brief "nested per-element default" measurement
// (2026-09-05): once an array pattern's element is itself a compound
// pattern (a nested array or a nested object, `[a = 1, [b = 2]] = xs` /
// `[{x = 3}] = ys`), Hermes always wraps the whole destructuring in its
// `__pc`-tracked exception region -- confirmed directly at every version,
// with and without a default present, and even in a parameter-default
// position (the inner extraction can throw, so the outer iterator's close
// must be exception-safe). This is the same "inherently pc-tracked" class
// as array rest, not a top-level-only artifact: precondition 6
// (`pc-tracked-region`) already refuses it correctly, so `70` is a pure
// refusal fixture (`--no-pass destructure` is byte-identical to the
// default pipeline) -- see `docs/lowering/destructuring.md` and the BUGS
// row for the measured IR.
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 70-destructure-nested-default (${version}) — nested array-in-array default stays refused (pc-tracked-region, inherent to the nested extraction)`, () => {
    const code = decompileFixture("70-destructure-nested-default", version);
    // Never a mis-rewrite: no top-level array-destructuring assignment for
    // either function is ever written, and a raw, unrewritten
    // `__hbc_iterBegin` call site survives for both `nestedArrayDefault`
    // and `nestedObjectDefault`.
    assert.doesNotMatch(code, /\[\w+ = 1, \[\w+ = 2\]\] = /);
    assert.doesNotMatch(code, /\[\{x: ?\w+ = 3\}\] = /);
    const calls = code.match(/= __hbc_iterBegin\(/g) ?? [];
    assert.ok(calls.length >= 2, `expected at least 2 unrewritten __hbc_iterBegin call sites, saw ${calls.length}`);
  });

  // pcclean-1130: once stage-A try-tail moves the close block out of the
  // protocol try, the INNER object default `{x = 3}` sits in a store-free try
  // and is soundly recovered (spec 16 §8.1 layout c). The OUTER array pattern
  // must still be refused: no array-pattern assignment, the raw iterator
  // protocol stays, and nothing else in the function changes.
  test(`destructure: 70-destructure-nested-default (${version}) — the outer array pattern is refused; only the inner object default is recovered`, () => {
    const withPass = decompileFixture("70-destructure-nested-default", version);
    // Single rung: the exact tree the ladder hands destructure vs what destructure alone makes of it
    // (replaces the decompile-with-`skip` comparison, which also changed every later rung's input).
    const point = snapshotBefore("destructure", { construct: "70-destructure-nested-default", v: Number(version.slice(1)) });
    const rung = runRung(point);
    assert.doesNotMatch(withPass, /^\s*\[[^\]\n]*\] = /m, "no array pattern may be rewritten");
    assert.match(withPass, /__hbc_iterBegin\(/, "the outer array protocol stays raw");
    const objPatterns = withPass.match(/\(\{\s*\w+:\s*\w+\s*=\s*[^}]+\}\s*=\s*\w+\)/g) ?? [];
    assert.ok(objPatterns.length <= 1, `at most the one inner object default is recovered, got ${objPatterns.length}`);
    if (objPatterns.length === 0) assert.equal(rung.text, point.text, "no inner default recovered: the rung must leave every function untouched");
    if (objPatterns.length === 0) assert.equal(rung.fired, false);
  });
}

// destr-1130: holes at v98/v99. Those versions discard the elided element's
// value (`__t[0];`, no stage register) behind a flag-copied early guard;
// v84/v94/v96 stage it into a dead register. `520-destructure-holes-all-
// versions` (leading, double, trailing and middle holes, logging iterables)
// must be recovered at every version with no raw iterator call left.
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 520-destructure-holes-all-versions (${version}) — every hole pattern is recovered`, () => {
    const code = decompileFixture("520-destructure-holes-all-versions", version);
    assert.match(code, /\[, \w+\] = \w+;/);
    assert.match(code, /\[\w+, , , \w+\] = \w+;/);
    assert.match(code, /\[\w+, ,\] = \w+;|\[\w+, , \] = \w+;/);
    assert.match(code, /\[\w+, , \w+\] = \w+;/);
    assert.doesNotMatch(code, /= __hbc_iterBegin\(/);
  });
}

// destr2-1130 (spec 16 §8.1): array rest is lowered with a pc-tracked try
// region guarding only the append store (close-on-abrupt-completion); that
// region is matched as part of the rest unit. Two leading holes fuse both
// discarded steps into the v98/v99 prologue block. The top-level site in
// the fixture stays refused (member targets, region spans past the pattern).
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 521-destructure-pc-region (${version}) — rest after an element and double leading holes are recovered`, () => {
    const code = decompileFixture("521-destructure-pc-region", version);
    assert.match(code, /\[\w+, \.\.\.\w+\] = \w+;/);
    assert.match(code, /\[\w+, , \.\.\.\w+\] = \w+;/);
    assert.match(code, /\[, , \w+\] = \w+;/);
    // Still lowered: the top-level site and `onlyRest`'s `[...t] = xs`
    // (no element block at all: hermesc inlines the loop exit, §8.1 rule R6).
    assert.equal(code.match(/= __hbc_iterBegin\(/g)?.length ?? 0, 2);
  });
}

// destr3-1130 (spec 16 §8.2): array targets that are closure-captured
// bindings (`_eN_k`) — the matcher used to refuse every non-register target.
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 522-destructure-captured-targets (${version}) — captured-binding targets are recovered`, () => {
    const code = decompileFixture("522-destructure-captured-targets", version);
    const captured = code.slice(code.indexOf("function captured("), code.indexOf("function reuse("));
    // v84/v94 stage through registers and store the bindings afterwards;
    // v96+ commit straight into the captured bindings inside the protocol.
    assert.match(captured, version === "v84" || version === "v94" ? /\[\w+, \w+\] = a1;/ : /\[_e\d+_0, _e\d+_1\] = a1;/);
    assert.doesNotMatch(captured, /__hbc_iterBegin\(/);
  });
}

// destr4-1130 (spec 16 §8.3): the destructure census's "destructure produced
// unparseable output" abandons were a context-free parse check -- a loop or
// label body leaving by a bare `continue` / `break L` never parses alone.
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 523-destructure-loop-context (${version}) — sites in loop/label bodies are recovered`, () => {
    const code = decompileFixture("523-destructure-loop-context", version);
    const pairs = code.slice(code.indexOf("function pairs("), code.indexOf("function gradient("));
    const gradient = code.slice(code.indexOf("function gradient("), code.indexOf("function skip("));
    assert.match(pairs, /\[\w+, \w+\] = \w+;/);
    assert.match(gradient, /\[, \w+, \w+\] = \w+;/);
    assert.doesNotMatch(gradient, /__hbc_iterBegin\(/);
  });
}

// destr5-1130 (spec 16 §8.4): the census's dominant check refusal,
// label-escape, was a name match -- a nested function declaration in the
// same list numbers its own labels from L0, so its `break L0` looked like
// a reference to the deleted run's `L0`.
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 524-destructure-label-reuse (${version}) — a nested function's same-named labels are not escapes`, () => {
    const code = decompileFixture("524-destructure-label-reuse", version);
    const arr = code.slice(code.indexOf("function makeArr("), code.indexOf("function makeObj("));
    assert.match(arr, /\[\w+, \w+\] = a1;/);
    assert.doesNotMatch(arr, /__hbc_iterBegin\(/);
  });
}

test("destructure: freeLabelRefs resolves labels per function, nearest enclosing first (spec 16 §8.4)", () => {
  const fn = (body: readonly Stmt[]): Stmt => ({ k: "func", name: "f", params: [], body });
  // A nested function's own `L0:` -- and a bare `break L0` inside a nested
  // function, which could never target an outer label -- are not free.
  assert.deepEqual([...freeLabelRefs([fn([labeled("L0", [brk("L0")])]), fn([brk("L0")])])], []);
  // An enclosing labeled statement or labeled loop binds its own label.
  assert.deepEqual([...freeLabelRefs([labeled("L0", [ifBreak(id("r0"), "L0")]), { k: "while", label: "L1", body: [{ k: "continue", label: "L1" }] }])], []);
  // A reference outside any binder is free, wherever it sits structurally.
  const tryS: Stmt = { k: "try", block: [brk("L2")], param: null, handler: [], finalizer: [brk("L3")] };
  const sw: Stmt = { k: "switch", disc: id("r0"), cases: [{ test: null, body: [brk("L4")] }] };
  assert.deepEqual([...freeLabelRefs([labeled("L0", [brk("L1")]), tryS, sw])].sort(), ["L1", "L2", "L3", "L4"]);
});

test("destructure: a sibling nested function reusing the run's label names does not block the rewrite (spec 16 §8.4)", () => {
  const body = firstTwoBody();
  const runLabels = body.flatMap((s) => (s.k === "labeled" ? [s.label] : []));
  assert.ok(runLabels.length > 0);
  const nested: Stmt = { k: "func", name: "g", params: [], body: runLabels.map((l) => labeled(l, [brk(l)])) };
  const list = [nested, ...body];
  const m = match(list, { ...ctx, fnBody: list });
  assert.notEqual(m, null);
  const after = destructure.rewrite(m!, ctx);
  assert.deepEqual(check(list, after, { ...ctx, fnBody: list }), { ok: true });
});

// destr6-1130 census: a single-element pattern's first step reads the begin
// tuple directly (`__t = __hbc_iterNext(__t[0], __t[1])`) -- hermesc keeps
// no next-method register when nothing steps again (spec 16 §8.5).
for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`destructure: 525-destructure-single-element (${version}) — a fused first step is recovered`, () => {
    const code = decompileFixture("525-destructure-single-element", version);
    for (const fn of ["one", "oneUse", "oneThen", "oneShort"]) {
      const at = code.indexOf(`function ${fn}(`);
      const body = code.slice(at, code.indexOf("\n    }", at));
      assert.match(body, /\[\w+\] = \w+;/, fn);
      assert.doesNotMatch(body, /__hbc_iterBegin\(/, fn);
    }
  });
}

// Sweep finding #37634 (iifehole-1130): a destructure run inside an
// emitter-reconstructed IIFE (src/emit/iife-reconstruct.ts, spec 27) shares
// the enclosing function's registers, so a register the run writes can be
// read by the OUTER function after the `(function () { ... })();` statement
// (react-navigation-example fn#7952: `return r3` after the IIFE). The matcher
// and the independent checker must both look past the IIFE's own list, into
// the enclosing function's continuation (`continuationAfter`, src/passes/ast.ts);
// the same holds for any nested list (an `if` arm, a loop body re-entered at its
// top). hermesc does not inline an IIFE containing a destructure (its
// iterator-close try blocks inlining), so this pins the shape on a hand-built tree.
{
  const run = skipMiddleBody().slice(0, 4); // L0..L3: the whole matched run
  // r8 is the undefined sentinel: a later read keeps it via a restore
  // (`r8 = undefined;`), pinned separately below.
  const internal = ["r1", "r2", "r5", "r6", "r7", "r9"];
  const shapes: readonly { readonly name: string; readonly wrap: (inner: readonly Stmt[], reg: string) => { fnBody: readonly Stmt[]; inner: readonly Stmt[] } }[] = [
    { name: "reconstructed IIFE, read after it", wrap: (inner, reg) => ({ fnBody: [{ k: "iife", body: inner }, ret(id(reg))], inner }) },
    { name: "if arm, read after the if", wrap: (inner, reg) => ({ fnBody: [{ k: "if", test: id("a2"), then: inner, else: [] }, ret(id(reg))], inner }) },
    { name: "loop body, read at the next iteration's top", wrap: (inner, reg) => {
      const body = [asg(id("r0"), id(reg)), ...inner];
      return { fnBody: [{ k: "while", label: null, test: id("a2"), body }, ret(lit("undefined"))], inner: body };
    } },
  ];
  for (const shape of shapes) {
    for (const reg of internal) {
      test(`destructure: #37634 ${shape.name} — matcher refuses when the enclosing function reads ${reg}`, () => {
        const { fnBody, inner } = shape.wrap(run, reg);
        assert.equal(match(inner, { ...ctx, fnBody }), null);
      });
      test(`destructure: #37634 ${shape.name} — checker independently rejects dropping a write of ${reg}`, () => {
        const { fnBody, inner } = shape.wrap(run, reg);
        // The pre-fix matcher's view: the inner list alone, no continuation.
        const blind = match(inner, { ...ctx, fnBody: inner });
        assert.notEqual(blind, null);
        const res = check(inner, destructure.rewrite(blind!, ctx), { ...ctx, fnBody });
        assert.equal(res.ok, false, JSON.stringify(res));
      });
    }
    test(`destructure: #37634 ${shape.name} — a read of a pattern binding (r3) after it is still fine`, () => {
      const { fnBody, inner } = shape.wrap(run, "r3");
      const m = match(inner, { ...ctx, fnBody });
      assert.notEqual(m, null);
      assert.deepEqual(check(inner, destructure.rewrite(m!, ctx), { ...ctx, fnBody }), { ok: true });
    });
    test(`destructure: #37634 ${shape.name} — a read of the undefined sentinel (r8) after it is restored`, () => {
      const { fnBody, inner } = shape.wrap(run, "r8");
      const m = match(inner, { ...ctx, fnBody });
      assert.notEqual(m, null);
      const out = destructure.rewrite(m!, ctx);
      assert.match(printProgram(out), /r8 = undefined;/);
      assert.deepEqual(check(inner, out, { ...ctx, fnBody }), { ok: true });
    });
  }
}

// destrreg-1130 (spec 16 §8.7): a header-committed stage register read after
// the run (fixture 630, hooks-style `[on, setOn]` deps) is restored by a
// `reg = slot` copy after the pattern instead of refusing the whole pattern
// (3a531a80 refused ~89 react-navigation sites). The VM equivalence of the
// recovered output is pinned by sweep-1130-destructure-reread.test.ts.
// v84/v94 never needed the copy: older hermesc destructures into plain
// registers and commits them to the environment AFTER the iterator close
// (`[r4, remember] = ...; _e2_0 = r4; _e2_1 = remember;`), so no stage
// register is header-committed and the pattern was never refused there.
for (const version of ["v84", "v94"]) {
  test(`destructure: 630-destructure-captured-target-reread (${version}) — register targets, slot commits after the pattern`, () => {
    const code = decompileFixture("630-destructure-captured-target-reread", version);
    for (const fn of ["useToggle", "pair"]) {
      const at = code.indexOf(`function ${fn}(`);
      const body = code.slice(at, code.indexOf("\n    }", at));
      assert.match(body, /\[\w+, \w+\] = [^;]+;/, fn);
      assert.doesNotMatch(body, /__hbc_iterBegin\(/, fn);
    }
  });
}
for (const version of ["v96", "v98", "v99"]) {
  test(`destructure: 630-destructure-captured-target-reread (${version}) — the stage copy keeps the pattern`, () => {
    const code = decompileFixture("630-destructure-captured-target-reread", version);
    const at = code.indexOf("function useToggle(");
    const body = code.slice(at, code.indexOf("\n    }", at));
    assert.match(body, /\[(_e\d+_\d+), (_e\d+_\d+)\] = [^;]+;\s*let (r\d+) = \1;/);
    assert.doesNotMatch(body, /__hbc_iterBegin\(/);
  });
}

// destrreg-1130 (spec 16 §8.7) negatives, on a hand-built copy of fixture
// 630's v99 `useToggle` (destructure's input, `--no-pass destructure`): the
// header `_e0_0 = r7` commits a stage register that `[r7, r6_2]` reads after
// the run. The `r7 = _e0_0` restore is exact only under every §8.7
// condition; each negative breaks exactly one and both the matcher and the
// checker (which re-derives the site and re-verifies each copy) must refuse.
{
  const n = (name: string): Expr => id(name);
  const ifBrk = (r: string, l: string): Stmt => ifBreak(n(r), l);
  const at = (o: string, i: number): Expr => mem(n(o), i);
  const eq = (a: string, b: string): Expr => ({ k: "bin", op: "===", left: n(a), right: n(b) });
  const run = (): Stmt[] => [
    labeled("L0", [
      asg(n("r1"), UNDEF),
      asg(n("__t"), call("__hbc_iterBegin", [call("makeState", [n("a1")])])),
      asg(n("r5"), at("__t", 0)), asg(n("r8"), at("__t", 1)),
      asg(n("__t"), call("__hbc_iterNext", [n("r5"), n("r8")])),
      asg(n("r3"), at("__t", 0)), asg(n("r5"), at("__t", 1)),
      asg(n("r6"), n("r5")), asg(n("r0"), eq("r6", "r1")),
      asg(n("r7"), UNDEF), ifBrk("r0", "L0"), asg(n("r7"), n("r3")), brk("L0"),
    ]),
    labeled("L1", [
      asg(n("_e0_0"), n("r7")), asg(n("r9"), UNDEF), ifBrk("r0", "L1"),
      asg(n("__t"), call("__hbc_iterNext", [n("r5"), n("r8")])),
      asg(n("r10"), at("__t", 0)), asg(n("r5"), at("__t", 1)),
      asg(n("r2"), eq("r5", "r1")), asg(n("r9"), UNDEF), asg(n("r0"), n("r2")),
      ifBrk("r2", "L1"), asg(n("r9"), n("r10")), asg(n("r0"), n("r2")), brk("L1"),
    ]),
    labeled("L2", [asg(n("_e0_1"), n("r9")), ifBrk("r0", "L2"), { k: "expr", expr: call("__hbc_iterClose", [n("r5"), lit("false")]) }, brk("L2")]),
  ];
  const decl: Stmt = { k: "decl", kind: "let", names: ["_e0_0", "_e0_1"] };
  const tail = (): Stmt[] => [ret({ k: "array", elements: [n("r7"), n("r9")] } as Expr)];
  const good = (): Stmt[] => [decl, ...run(), ...tail()];
  const ok = (body: readonly Stmt[], list: readonly Stmt[] = body) => {
    const m = match(list, { ...ctx, fnBody: body });
    assert.notEqual(m, null);
    const out = destructure.rewrite(m!, ctx);
    return { out, res: check(list, out, { ...ctx, fnBody: body }) };
  };

  test("destructure: §8.7 a once-written own slot restores its stage register after the pattern", () => {
    const { out, res } = ok(good());
    assert.deepEqual(res, { ok: true });
    assert.match(printProgram(out), /\[_e0_0, _e0_1\] = makeState\(a1\);\s*r7 = _e0_0;/);
  });
  const negatives: readonly { readonly name: string; readonly body: () => { body: Stmt[]; list?: Stmt[] } }[] = [
    { name: "the slot is written twice (a later top-level write)", body: () => ({ body: [decl, ...run(), asg(n("_e0_0"), lit("1")), ...tail()] }) },
    { name: "the slot is written again inside a nested closure", body: () => ({ body: [decl, ...run(), { k: "func", name: "g", params: [], body: [asg(n("_e0_0"), lit("1"))] } as Stmt, ...tail()] }) },
    { name: "the slot is not declared by this function", body: () => ({ body: [...run(), ...tail()] }) },
    { name: "the stage register is live into a handler", body: () => {
      const list = [...run(), ...tail()];
      return { body: [decl, { k: "try", block: list, param: "e", handler: [ret(n("r7"))] } as Stmt], list };
    } },
  ];
  for (const neg of negatives) {
    test(`destructure: §8.7 refuses when ${neg.name}`, () => {
      const { body, list = body } = neg.body();
      assert.equal(match(list, { ...ctx, fnBody: body }), null);
      // The checker re-derives the site, so the good tree's rewrite (spliced
      // into the negative tree) is rejected too.
      const g = good();
      const m = match(g, { ...ctx, fnBody: g });
      const out = destructure.rewrite(m!, ctx);
      const pattern = out.find((s) => s.k === "expr" && s.expr.k === "destructure")!;
      const copy = out[out.indexOf(pattern) + 1]!;
      const runLen = 3;
      const start = list.findIndex((s) => s.k === "labeled" && s.label === "L0");
      const tampered = [...list.slice(0, start), pattern, copy, ...list.slice(start + runLen)];
      assert.equal(check(list, tampered, { ...ctx, fnBody: body }).ok, false);
    });
  }
  for (const [what, mutate] of [
    ["copies the wrong slot", (): Stmt => asg(n("r7"), n("_e0_1"))],
    ["copies into the wrong register", (): Stmt => asg(n("r9"), n("_e0_0"))],
    ["is dropped", null],
  ] as const) {
    test(`destructure: §8.7 checker rejects a tampered stage copy (${what})`, () => {
      const g = good();
      const { out } = ok(g);
      const i = out.findIndex((s) => s.k === "expr" && s.expr.k === "destructure") + 1;
      const bad = mutate === null ? [...out.slice(0, i), ...out.slice(i + 1)] : [...out.slice(0, i), mutate(), ...out.slice(i + 1)];
      assert.equal(check(g, bad, { ...ctx, fnBody: g }).ok, false);
    });
  }
}

// Sweep finding #37732 (react-navigation-example fn#11288, HBC 98): the
// "element register is dead after the run" proof took the first def of the
// register in pre-order as a kill, even one nested in an `if` arm (hermesc
// reuses a later element's register as scratch on a throwing invariant path).
// The normal path still reads it, so the element was printed as a hole and
// its write dropped (`[r16, arr3, , ,] = a1` then `r14(r16, r9)`). Only an
// unconditional redefinition kills now (`liveOnEntry`, src/passes/ast.ts), in
// the matcher and, independently, in the checker's dropped-write rescan.
// Construct fixture: 632-destructure-conditional-reuse-reread.
{
  const condReuse = (): readonly Stmt[] => {
    const b = firstTwoBody();
    const ifThrow: Stmt = { k: "if", test: id("a2"), then: [asg(id("r1"), lit("5")), { k: "throw", arg: id("r1") }], else: [] };
    return [b[0]!, b[1]!, b[2]!, ifThrow, b[3]!, b[4]!];
  };
  test("destructure: #37732 liveOnEntry — a def in an if arm is not a kill; a plain or block-leading def is", () => {
    assert.deepEqual([...liveOnEntry(condReuse().slice(3))].sort(), ["r1", "r2"]);
    assert.equal(liveOnEntry([asg(id("r1"), lit("1")), ret(id("r1"))]).has("r1"), false);
    assert.equal(liveOnEntry([labeled("L9", [asg(id("r1"), lit("1")), ifBreak(id("a2"), "L9")]), ret(id("r1"))]).has("r1"), false);
    assert.equal(liveOnEntry([labeled("L9", [ifBreak(id("a2"), "L9"), asg(id("r1"), lit("1"))]), ret(id("r1"))]).has("r1"), true);
    assert.equal(liveOnEntry([ifBreak(id("a2"), "Lout"), asg(id("r1"), lit("1")), ret(id("r1"))]).has("r1"), true);
    assert.equal(liveOnEntry([asg(id("r1"), { k: "bin", op: "+", left: id("r1"), right: lit("1") })]).has("r1"), true);
  });
  test("destructure: #37732 matcher binds an element whose register an if arm reuses before the later read", () => {
    const body = condReuse();
    const m = match(body, { ...ctx, fnBody: body });
    assert.notEqual(m, null);
    const out = destructure.rewrite(m!, ctx);
    assert.match(printProgram(out), /\[r2, r1\] = a1;/);
    assert.deepEqual(check(body, out, { ...ctx, fnBody: body }), { ok: true });
  });
  test("destructure: #37732 checker independently rejects a hole for that element", () => {
    const body = condReuse();
    const m = match(body, { ...ctx, fnBody: body });
    assert.notEqual(m, null);
    const d = m!.data as ArrayPatternSite;
    const tampered = { ...m!, data: { ...d, elements: [d.elements[0]!, { hole: true as const }] } };
    const res = check(body, destructure.rewrite(tampered, ctx), { ...ctx, fnBody: body });
    assert.equal(res.ok, false, JSON.stringify(res));
  });
}

test("destructure: a nested-object default reusing the source register is not flattened (gen1-1214, fixture 1120)", () => {
  // `{ r: { p: z = 5 } = {} } = r1` lowers to L2 (r1 = r1.r, default {}) then L3 (r2 = r1.p off the NEW r1).
  // Fusing both into one pattern on r1 reads `p` off the outer object.
  const rd = (obj: string, key: string): Expr => ({ k: "member", obj: id(obj), prop: lit(`"${key}"`), computed: false });
  const L2 = labeled("L2", [asg(id("r1"), rd("r1", "r")), ifBreak({ k: "bin", op: "!==", left: id("r1"), right: id("r7") }, "L2"), asg(id("r1"), { k: "object", props: [] } as Expr), brk("L2")]);
  const L3 = labeled("L3", [asg(id("r2"), rd("r1", "p")), ifBreak({ k: "bin", op: "!==", left: id("r2"), right: id("r7") }, "L3"), asg(id("r2"), lit("5")), brk("L3")]);
  const body: Stmt[] = [asg(id("r7"), UNDEF), L2, L3, ret(id("r2"))];
  const m = match(body, { ...ctx, fnBody: body });
  if (m === null) return;
  assert.ok(m.data.kind === "object" && (m.data.endIndex <= 2 || m.data.startIndex >= 2), `run spans the source reuse: ${JSON.stringify(m.data)}`);
});

// H3 (explicit ladder §5): a mutated rewrite on a real fixture. The mutated rewrite swaps the first two
// elements of every destructuring pattern; `check` must refuse every such site, record the reason, and leave
// that function's tree exactly as the ladder handed it over.
test("destructure: a mutated rewrite on fixture 37 is refused by the rung's own check and the function is left untouched (single rung)", () => {
  const p = snapshotBefore("destructure", { construct: "37-destructuring-array", v: 94 });
  const real = destructure as unknown as import("../../../src/passes/types.ts").Pass;
  const good = runRung(p);
  assert.ok(good.fired, "control: the unmutated rung fires on fixture 37");
  const mutatedPass = {
    ...real,
    rewrite: (m: never, c: never) => {
      const out = (real.rewrite as (m: never, c: never) => readonly Stmt[])(m, c);
      return out.map((st) => {
        if (st.k !== "expr" || st.expr.k !== "destructure" || st.expr.pattern.k !== "parr") return st;
        const els = [...st.expr.pattern.elements];
        if (els.length < 2) return st;
        [els[0], els[1]] = [els[1]!, els[0]!];
        return { ...st, expr: { ...st.expr, pattern: { ...st.expr.pattern, elements: els } } };
      });
    },
  } as unknown as import("../../../src/passes/types.ts").Pass;
  const r = runRung(p, { pass: mutatedPass });
  const abandoned = [...r.perFunction.values()].flatMap((f) => f.abandoned);
  assert.equal(r.fired, false, "every mutated site must be refused");
  assert.ok(abandoned.length > 0, "the refusal is recorded");
  assert.equal(r.text, p.text, "refused functions are left exactly as handed over");
});
