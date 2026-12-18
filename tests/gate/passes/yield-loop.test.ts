// ACCEPTANCE: docs/specs/passes/29-yield-loop.md, rung `yield-loop` (stage B,
// catalogue row R15) -- the CYCLIC v<=96 coroutine, i.e. the generator whose
// suspend graph has a back edge, which spec 25 refuses as R-Y5.
//
// Rung-owned properties only: counts, shapes, refusal evidence and unit
// properties of the framework helper. No whole-output comparison against a
// shared fixture (CLAUDE.md testing rules / CONSOLIDATION section B item 7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";
import { branchArmInlinable, regionTransparent, retRegPrivate } from "../../../src/passes/generator-shape.ts";
import { restructureSegments } from "../../../src/passes/tree.ts";
import { repoRoot } from "../../support/paths.ts";

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const js = (fixture: string, version: string, skip: readonly string[] = []): string =>
  decompile(readFileSync(join(CONSTRUCTS, fixture, `${version}.hbc`)), { resolveV98Ambiguity: true, passes: skip.length > 0 ? { skip } : {} }).code;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;

/** The text of `function* <name>(` up to the next declaration at the same
 *  indent. A regex over one function, never a comparison of the whole file. */
function generatorBody(code: string, name: string): string {
  const at = code.indexOf(`function* ${name}(`);
  assert.notEqual(at, -1, `no \`function* ${name}\` in the output`);
  const rest = code.slice(at);
  const end = rest.indexOf("\n    }\n");
  return end === -1 ? rest : rest.slice(0, end);
}

const OPCODE_ERA = ["v84", "v94", "v96"] as const;
const LOWERED_ERA = ["v98", "v99"] as const;
const RESIDUE = /__state|__done|__sent|__isReturn|__isThrow|__this\b|__args\b/;

// The two cyclic groups spec 25 section 1.4 named and refused.
const CYCLIC = [
  ["23-generator-basic", "counter"],
  ["26-infinite-generator-take", "naturals"],
] as const;

// ---------------------------------------------------------------------------
// Section 5 items 1-3: the back edge is recovered, and only by this rung.
// ---------------------------------------------------------------------------

for (const version of OPCODE_ERA) {
  test(`yield-loop recovers the cyclic generators as function* with a loop at ${version}`, () => {
    for (const [fixture, name] of CYCLIC) {
      const on = js(fixture, version);
      const off = js(fixture, version, ["yield-loop"]);
      assert.doesNotMatch(off, new RegExp(`function\\* ${name}\\(`), `${fixture} ${version}: ${name} is yield-loop's, so yield-recovery alone must leave it a shim (R-Y5)`);
      const body = generatorBody(on, name);
      assert.match(body, /while \(true\)/, `${fixture} ${version}: the back edge must become a real loop`);
      assert.match(body, /\byield\b/, `${fixture} ${version}: the suspend site must become a yield`);
      assert.match(body, /continue [A-Za-z_$][\w$]*;/, `${fixture} ${version}: the back edge must be spelled as a labelled continue`);
      // yield-1130: 26's fibonacci (R-Y9 through a labelled block) is the second.
      const consumed = fixture === "26-infinite-generator-take" ? 2 : 1;
      assert.equal(count(on, /__hbc_makeGenerator\(/g), count(off, /__hbc_makeGenerator\(/g) - consumed, `${fixture} ${version}: exactly ${consumed} further shim site(s) consumed`);
    }
  });

  test(`yield-loop leaves no protocol residue in a group it recovered at ${version}`, () => {
    for (const [fixture, name] of CYCLIC) {
      assert.doesNotMatch(generatorBody(js(fixture, version), name), RESIDUE, `${fixture} ${version}: ${name}`);
    }
  });
}

test("yield-loop is inert at v98/v99, where a generator is gen-lowered's idiom (catalogue row 18)", () => {
  for (const version of LOWERED_ERA) {
    for (const [fixture] of CYCLIC) {
      assert.equal(js(fixture, version), js(fixture, version, ["yield-loop"]), `${fixture} ${version}: the version guard must make the rung a no-op`);
    }
  }
});

/** Undo fixture 1501's shim shell: `function* f(` ... `return yield* rN;`
 *  back to the plain stub it wraps. */
function unshell(text: string): string {
  return text.replace(/function\* (\w+)\(((?:(?!function\*)[^])*?)return yield\* (r\d+);/g, (_all, name: string, mid: string, reg: string) => `function ${name}(${mid}return ${reg};`);
}

test("yield-loop does not touch the acyclic groups yield-recovery already owns", () => {
  for (const version of OPCODE_ERA) {
    for (const fixture of ["24-generator-return-throw", "27-async-await-basic", "28-async-await-error"]) {
      // Fixture 1501: yield-loop (the last generator rung) only wraps a group
      // yield-recovery refused in the shim shell; it recovers nothing else.
      assert.equal(unshell(js(fixture, version)), js(fixture, version, ["yield-loop"]), `${fixture} ${version}`);
    }
    // 25-generator-delegation's `inner` is yield-recovery's; `outer` and
    // `delegatesToArray` stay refused (R-Y6), back edge or not.
    const on = js("25-generator-delegation", version);
    assert.match(on, /function\* inner\(/, version);
    for (const delegating of ["outer", "delegatesToArray"]) {
      assert.doesNotMatch(unshell(on), new RegExp(`function\\* ${delegating}\\(`), `${version}: ${delegating} delegates (R-Y6)`);
    }
  }
});

// ---------------------------------------------------------------------------
// Section 5 item 4: refusals are counted and reported, never silent.
// ---------------------------------------------------------------------------

test("spec 29 section 4: a yield-loop refusal surfaces as a W_PASS_REFUSED diagnostic", () => {
  // 25-generator-delegation's `outer` delegates (R-Y6) and has a back edge.
  const r = decompile(readFileSync(join(CONSTRUCTS, "25-generator-delegation", "v94.hbc")), { resolveV98Ambiguity: true });
  const refused = r.diagnostics.filter((d) => d.code === "W_PASS_REFUSED" && (d.context as { pass?: string }).pass === "yield-loop");
  assert.ok(refused.length > 0, "yield-loop must report its refusals for this fixture");
  assert.ok(
    refused.some((d) => (d.context as { reason?: string }).reason === "delegated-yield"),
    `outer's yield* is R-Y6; got ${JSON.stringify(refused.map((d) => d.context))}`,
  );
});

// yield-1130: the forced-return register redefined inside the continuation's
// leading labelled block (a destructuring swap), and an entry lead that is a
// closure creation or the emitter's sloppy-mode `this` coercion, were refused.
for (const version of OPCODE_ERA) {
  test(`yield-1130 (${version}): 26's fibonacci and 530's three generators recover to function*`, () => {
    assert.match(js("26-infinite-generator-take", version), /function\* fibonacci\(/, `${version}: fibonacci`);
    const code = js("530-generator-resume-lead-and-block-redef", version);
    for (const name of ["fib", "withHelper", "sloppyThis"]) {
      assert.doesNotMatch(generatorBody(code, name), RESIDUE, `${version}: ${name} keeps protocol residue`);
    }
  });
}

// yield-1130 soundness: R-Y9 must see a DEFINITION on every path, not any
// write. `if (c) r2 = 1; return r2;` reads the deleted `__isReturn` value on
// the path where the write did not run; the old scan stopped at the first
// statement containing any write and accepted it.
const asg = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name }, value } });
const id = (name: string): Expr => ({ k: "ident", name });
const one: Expr = { k: "lit", text: "1" };
const ret = (arg: Expr): Stmt => ({ k: "return", arg });
test("yield-1130 R-Y9: a conditional write is not a definition", () => {
  const cont: Stmt[] = [{ k: "if", test: id("a1"), then: [asg("r2", one)], else: [] }, ret(id("r2"))];
  assert.equal(retRegPrivate(cont, "r2"), false);
  assert.equal(retRegPrivate([{ k: "if", test: id("a1"), then: [asg("r2", one)], else: [] }, asg("r2", one), ret(id("r2"))], "r2"), true);
});
test("yield-1130 R-Y9: a sideways exit before the definition is refused; one after is fine", () => {
  assert.equal(retRegPrivate([lbl("L1", [{ k: "if", test: id("a1"), then: [brk("L1")], else: [] }, asg("r2", one)]), ret(id("r2"))], "r2"), false);
  assert.equal(retRegPrivate([lbl("L1", [asg("r2", one), { k: "if", test: id("a1"), then: [brk("L1")], else: [] }]), ret(id("r2"))], "r2"), true);
});
test("yield-1130 R-Y9: a try defines the register only if its handler does too", () => {
  const tryOf = (handler: Stmt[]): Stmt => ({ k: "try", block: [asg("r3", id("a1")), asg("r2", one)], param: "e", handler });
  assert.equal(retRegPrivate([tryOf([asg("r2", id("e"))]), ret(id("r2"))], "r2"), true);
  assert.equal(retRegPrivate([tryOf([ret(id("r2"))])], "r2"), false);
  assert.equal(retRegPrivate([tryOf([asg("r3", one)]), ret(id("r2"))], "r2"), false);
});

for (const version of OPCODE_ERA) {
  test(`yield-1130 (${version}): 531's conditional-write generators, 532's yield in a branch below the dispatcher and 533's this-coercion lead recover`, () => {
    const a = js("531-generator-retreg-conditional-write", version);
    for (const name of ["maybe", "tryWrite", "loopWrite", "phi", "shortCircuit"]) assert.doesNotMatch(generatorBody(a, name), RESIDUE, `${version}: ${name}`);
    const b = js("532-generator-yield-in-branch-in-try", version);
    for (const name of ["inTry", "earlyOut"]) assert.doesNotMatch(generatorBody(b, name), RESIDUE, `${version}: ${name}`);
    // 533: the sloppy-mode `this` coercion hoisted ahead of the first resume.
    const c = js("533-generator-sloppy-this-entry-lead", version);
    for (const name of ["ask", "guarded"]) assert.doesNotMatch(generatorBody(c, name), RESIDUE, `${version}: ${name}`);
    assert.doesNotMatch(c, /__sent|__isReturn/, `${version}: 533 keeps protocol residue`);
  });
}
for (const version of OPCODE_ERA) {
  test(`yield3-1130 R-Y4 (${version}): 534's forced-return arms that run a finally / close a for-of iterator recover`, () => {
    const c = js("534-generator-return-runs-finally", version);
    for (const name of ["fin", "closes", "throwsInFinally"]) {
      const body = generatorBody(c, name);
      assert.doesNotMatch(body, RESIDUE, `${version}: ${name}`);
      // The duplicated cleanup runs on the return completion only.
      assert.match(body, /finally \{\n\s*if \(__returning\d+\) \{/, `${version}: ${name} has no return-guarded finally`);
    }
    // `nested`'s forced arm holds a try whose handler breaks to the shared
    // outer handler: a control transfer, so it still refuses R-Y4.
    // Fixture 1501: refused, it is still a generator function -- the shim
    // shell, whose body is the untouched state machine.
    assert.match(c, /function\* nested\([^]*?return yield\* r\d+;/, `${version}: nested must stay refused (shim shell only)`);
    assert.doesNotMatch(generatorBody(c, "nested").split("function _fn")[0]!, /\byield [^*]/, `${version}: nested must stay refused`);
  });
}
test("yield-1130 R-Y5: an arm inlined into a branch must not fall out of it or use a bare jump", () => {
  assert.equal(branchArmInlinable([asg("r1", one), ret(id("r1"))]), true);
  assert.equal(branchArmInlinable([asg("r1", one), brk("L1")]), true);
  assert.equal(branchArmInlinable([asg("r1", one)]), false, "falls out of the branch");
  assert.equal(branchArmInlinable([{ k: "if", test: id("a1"), then: [brk(null)], else: [] }, ret(id("r1"))]), false, "bare break bound to the switch");
  assert.equal(branchArmInlinable([{ k: "if", test: id("a1"), then: [ret(one)], else: [asg("r1", one)] }]), false, "else arm falls through");
});

// ---------------------------------------------------------------------------
// Section 5 item 5: `restructureSegments` (spec 25's F25-4) on its own.
// ---------------------------------------------------------------------------

const brk = (label: string | null): Stmt => ({ k: "break", label });
const lbl = (label: string, body: readonly Stmt[]): Stmt => ({ k: "labeled", label, body });
const nop = (name: string): Stmt => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name }, value: { k: "lit", text: "0" } } });

test("restructureSegments: a body with no escaping break is returned unchanged, with no loop", () => {
  const body = [lbl("L0", [brk("L0")]), nop("r0")];
  const r = restructureSegments(body);
  assert.ok(r.ok);
  assert.equal(r.loops, 0);
  assert.deepEqual(r.body, body);
});

test("restructureSegments: one back edge becomes one labelled `while (true)` with a `continue`", () => {
  //  L0: { r0 = 0; }  r1 = 0; break L0;   <- the break has escaped L0
  const r = restructureSegments([lbl("L0", [nop("r0")]), nop("r1"), brk("L0")]);
  assert.ok(r.ok);
  assert.equal(r.loops, 1);
  assert.equal(r.body.length, 2);
  const loop = r.body[1]!;
  assert.equal(loop.k, "while");
  assert.equal(loop.k === "while" ? loop.label : null, "L0");
  const inner = loop.k === "while" ? loop.body : [];
  assert.deepEqual(
    inner.map((s) => s.k),
    ["expr", "continue", "break"],
    "the escaped break becomes `continue L0` and the loop gets its fallthrough exit",
  );
});

test("restructureSegments: R-YL2 refuses a break whose label has no block at all", () => {
  const r = restructureSegments([nop("r0"), brk("L9")]);
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.reason, /break L9/);
});

test("restructureSegments: R-YL3 refuses an escaped `continue`", () => {
  const r = restructureSegments([lbl("L0", [nop("r0")]), { k: "continue", label: "L0" }]);
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.reason, /continue L0/);
});

test("restructureSegments: a nested function is opaque -- its breaks are not this body's edges", () => {
  const inner: Stmt = { k: "func", name: "f", params: [], body: [brk("L0")] };
  const body = [lbl("L0", [nop("r0")]), inner];
  const r = restructureSegments(body);
  assert.ok(r.ok);
  assert.equal(r.loops, 0);
});

// ---------------------------------------------------------------------------
// Regression: shim-1130 (fixture 341's `g`, yield-loop `shim-shape` "resume
// prologue does not open with `<reg> = __sent`"). The dispatcher's `case 0`
// breaks the OUTER label, so the entry is the outer label's tail and the inner
// tail is a loop segment; `findDispatcher` saw no dispatcher at all and read
// the whole step closure as a zero-yield body. `swapEntryLabels` reorders the
// two labels when no jump can tell the difference. RED before, green after.
// ---------------------------------------------------------------------------

for (const version of OPCODE_ERA) {
  test(`shim-1130: 341-closure-per-generator-resume's g (case 0 breaks the outer label) recovers at ${version}`, () => {
    const on = js("341-closure-per-generator-resume", version);
    const body = generatorBody(on, "g");
    assert.match(on, /function\* g\(/, `${version}: g must be a function*`);
    assert.doesNotMatch(body, RESIDUE, `${version}: no protocol residue in g`);
    assert.equal(count(body, /\byield\b/g), 4, `${version}: g's four suspend sites become yields`);
    assert.match(body, /while \(true\)/, `${version}: the for loop's back edge becomes a real loop`);
    assert.equal(count(on, /__hbc_makeGenerator\(/g), 1, `${version}: only the helper definition mentions the shim`);
  });
}

// ---------------------------------------------------------------------------
// Regression: yield500-1130 (fixture 500's `steps`, yield-loop
// `cyclic-dispatch`). Every source `try` over-reaches the step closure, so the
// dispatcher sits in all n `__pc`-guarded regions and suspend site k only in
// regions k..n. A region the arm's `__pc` values can never satisfy rethrows
// everything the arm throws and is transparent for it (spec 29 section 9).
// RED before, green after.
// ---------------------------------------------------------------------------

for (const version of OPCODE_ERA) {
  for (const [fixture, yields] of [["536-generator-try-ladder-small", 3], ["537-generator-nested-try-regions", 3], ["500-try-ladder-deep", 20]] as const) {
    test(`yield500-1130: ${fixture} (suspend sites outside the arms' guarded regions) recovers at ${version}`, () => {
      const name = fixture.startsWith("537") ? "nest" : "steps";
      const on = js(fixture, version);
      const body = generatorBody(on, name);
      assert.match(on, new RegExp(`function\\* ${name}\\(`), `${version}: ${name} must be a function*`);
      assert.doesNotMatch(body, RESIDUE, `${version}: no protocol residue in ${name}`);
      assert.equal(count(body, /\byield\b/g), yields, `${version}: one yield per region`);
    });
  }
}

const pcStore = (n: number): Stmt => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name: "__pc" }, value: { k: "lit", text: String(n) } } });
const pcGuard = (a: number, b: number): Expr => ({
  k: "unary",
  op: "!",
  arg: {
    k: "logical",
    op: "&&",
    left: { k: "bin", op: ">=", left: { k: "ident", name: "__pc" }, right: { k: "lit", text: String(a) } },
    right: { k: "bin", op: "<=", left: { k: "ident", name: "__pc" }, right: { k: "lit", text: String(b) } },
  },
} as Expr);
const region = (a: number, b: number, extra: Partial<Stmt & { k: "try" }> = {}): Stmt => ({
  k: "try",
  block: [],
  param: "_exc0",
  handler: [{ k: "if", test: pcGuard(a, b), then: [{ k: "throw", arg: { k: "ident", name: "_exc0" } }], else: [] }, { k: "break", label: "L5" }],
  ...extra,
} as Stmt);
const exit: Stmt = { k: "return", arg: null };

test("yield500-1130: regionTransparent accepts only a guard the arm's __pc values never satisfy", () => {
  assert.equal(regionTransparent(region(2, 4), [pcStore(10), pcStore(11), exit], []), true, "disjoint");
  assert.equal(regionTransparent(region(2, 4), [pcStore(10), pcStore(3), exit], []), false, "a store inside the guard");
  assert.equal(regionTransparent(region(2, 4), [pcStore(10), exit], [pcStore(2)]), false, "a lead store inside the guard");
  assert.equal(regionTransparent(region(2, 4), [exit], []), false, "no store before the first statement: __pc is unknown");
  assert.equal(regionTransparent(region(2, 4), [exit], [pcStore(25)]), true, "the lead sets __pc");
  const readsPc: Stmt = { k: "expr", expr: { k: "assign", target: { k: "ident", name: "r1" }, value: { k: "ident", name: "__pc" } } };
  assert.equal(regionTransparent(region(2, 4), [pcStore(10), readsPc, exit], []), false, "a non-store mention of __pc");
  assert.equal(regionTransparent(region(2, 4, { finalizer: [exit] }), [pcStore(10), exit], []), false, "a finally runs on the way out");
  const unguarded = { ...region(2, 4), handler: [{ k: "break", label: "L5" }] } as Stmt;
  assert.equal(regionTransparent(unguarded, [pcStore(10), exit], []), false, "no __pc guard");
});
