// closure-naming v2 (docs/specs/passes/38-closure-naming.md section 5): the
// escape rule replaces v1's "only inert statements before the store". The
// slot can be read before its store only through the owner frame itself or
// through a closure that reads it, so the rename is sound when nothing before
// the store mentions the slot or a frame function that (transitively) reads
// it. A store under a top-level labeled block or `try` block is admitted when
// no abrupt exit before the store can reach code that reads the slot.
// Pure: hand-built owner bodies only.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit, un } from "../../../src/emit/ast.ts";
import { classify, slotReaders } from "../../../src/passes/closure-naming/match.ts";
import { applyRenames } from "../../../src/passes/closure-naming/rewrite.ts";
import { check } from "../../../src/passes/closure-naming/check.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import type { ClosureRename } from "../../../src/passes/closure-naming/match.ts";

const SLOT = "_e1_0";
const ctx = { functionIndex: 1, fnParams: { names: ["a0"], simple: true }, module: { closureSlotNames: () => [{ slotName: SLOT, name: "helper" }] } } as unknown as PassContext;
const call = (callee: Expr, ...args: Expr[]): Expr => ({ k: "call", callee, args }) as Expr;
const fnDecl = (name: string, body: readonly Stmt[]): Stmt => ({ k: "func", name, params: [], body });
const fnExpr = (body: readonly Stmt[]): Expr => ({ k: "func", name: null, params: [], body }) as Expr;
const expr = (e: Expr): Stmt => ({ k: "expr", expr: e });
const assign = (name: string, value: Expr): Stmt => expr({ k: "assign", target: id(name), value } as Expr);
const STORE = assign(SLOT, id("helper"));
const readsSlot = (): Stmt[] => [{ k: "return", arg: call(id(SLOT)) }];
/** let slot; function helper; <pre...>; slot = helper; function use() { return slot(); } */
const owner = (pre: readonly Stmt[], post: readonly Stmt[] = []): Stmt[] => [
  { k: "decl", kind: "let", names: [SLOT, "r0"] },
  fnDecl("helper", [{ k: "return", arg: lit("1") }]),
  fnDecl("use", readsSlot()),
  ...pre,
  STORE,
  ...post,
  { k: "return", arg: id("use") },
];
const renameOf = (body: readonly Stmt[]): ClosureRename => {
  const r = classify(body, ctx)[0]!;
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.rename;
};
const verdict = (body: readonly Stmt[]): string => {
  const r = classify(body, ctx)[0]!;
  return r.ok ? "ok" : r.reason;
};

test("closure-naming v2: a require-style call before the store is fine (it cannot reach an uncreated closure)", () => {
  assert.equal(verdict(owner([assign("r0", call(id("require"), lit("1"))), expr(call(id("a0"), lit('"x"')))])), "ok");
  // Since the slot-order obligation (spec 38 section 7) the declaration moves
  // to the store, so a direct use of the name before it would see `let`'s
  // TDZ: refused (was "ok" while the hoisted declaration stayed).
  assert.equal(verdict(owner([expr(call({ k: "member", obj: id("console"), prop: id("log"), computed: false } as Expr, id("helper")))])), "owner-binding");
});

test("closure-naming v2: a slot-reading closure created, passed, stored or called before the store refuses", () => {
  assert.equal(verdict(owner([expr(call(id("use")))])), "read-before-store", "called");
  assert.equal(verdict(owner([expr(call(id("register"), id("use")))])), "read-before-store", "passed");
  assert.equal(verdict(owner([expr({ k: "assign", target: { k: "member", obj: id("a0"), prop: id("f"), computed: false }, value: id("use") } as Expr)])), "read-before-store", "stored on an object");
  assert.equal(verdict(owner([expr(call(id("register"), fnExpr(readsSlot())))])), "read-before-store", "created inline");
  assert.equal(verdict(owner([assign("r0", un("typeof ", id(SLOT)))])), "read-before-store", "direct read");
  // Transitive: `wrap` reads no slot but calls `use`, which does.
  const wrap = fnDecl("wrap", [{ k: "return", arg: call(id("use")) }]);
  assert.equal(verdict([wrap, ...owner([expr(call(id("wrap")))])]), "read-before-store", "through wrap");
  // An unrelated hoisted function may run before the store.
  const other = fnDecl("other", [{ k: "return", arg: lit("2") }]);
  assert.equal(verdict([other, ...owner([expr(call(id("other")))])]), "ok");
  assert.equal(verdict(owner([{ k: "raw", text: "x" }])), "read-before-store", "raw hides names");
});

test("closure-naming v2: slotReaders is the slot plus every frame function that reaches it", () => {
  const body = [fnDecl("a", [expr(call(id("b")))]), fnDecl("b", readsSlot()), fnDecl("c", [expr(call(id("d")))]), fnDecl("d", [])];
  assert.deepEqual([...slotReaders(body, SLOT)].sort(), [SLOT, "a", "b"]);
});

test("closure-naming v2: a store under a top-level labeled block is renamed unless a break before it can skip it", () => {
  const labeled = (pre: readonly Stmt[]): Stmt[] => [
    { k: "decl", kind: "let", names: [SLOT] },
    fnDecl("helper", []),
    fnDecl("use", readsSlot()),
    { k: "labeled", label: "L1", body: [expr(call(id("require"))), ...pre, STORE, expr(call(id("use")))] },
    { k: "return", arg: id("use") },
  ];
  assert.equal(verdict(labeled([])), "ok");
  const body = labeled([]);
  const after = applyRenames(body, [renameOf(body)]);
  assert.doesNotMatch(JSON.stringify(after), new RegExp(SLOT));
  assert.deepEqual(check(body, after, ctx), { ok: true });
  const brk: Stmt = { k: "if", test: id("a0"), then: [{ k: "break", label: "L1" }], else: [] };
  assert.equal(verdict(labeled([brk])), "abrupt-before-store");
});

test("closure-naming v2: a store under a top-level try is renamed only if nothing after a throw reads the slot", () => {
  const guarded = (handler: readonly Stmt[], post: readonly Stmt[]): Stmt[] => [
    { k: "decl", kind: "let", names: [SLOT] },
    fnDecl("helper", []),
    { k: "try", block: [expr(call(id("require"))), STORE, expr(call(id("print"), fnExpr(readsSlot())))], param: "e", handler },
    ...post,
  ];
  assert.equal(verdict(guarded([expr(call(id("print"), id("e")))], [])), "ok");
  assert.equal(verdict(guarded([expr(call(id("print"), fnExpr(readsSlot())))], [])), "abrupt-before-store", "handler reads");
  assert.equal(verdict(guarded([], [{ k: "return", arg: fnExpr(readsSlot()) }])), "abrupt-before-store", "after-try reads");
  // A slot-reading function declared after the try is only a definition.
  assert.equal(verdict(guarded([], [fnDecl("late", readsSlot())])), "ok");
});

test("closure-naming v2: the escape rule still refuses a store under an `if` (not once-run)", () => {
  const b: Stmt[] = [{ k: "decl", kind: "let", names: [SLOT] }, fnDecl("helper", []), { k: "if", test: id("a0"), then: [STORE], else: [] }];
  assert.equal(verdict(b), "no-store");
});

test("closure-naming v2: a frame-local copy of a slot reader before the store is not an escape, but calling the copy is", () => {
  assert.equal(verdict(owner([assign("r0", id("use")), expr(call(id("require")))])), "ok");
  assert.equal(verdict(owner([assign("r0", id("use")), expr(call(id("r0")))])), "read-before-store");
  assert.equal(verdict(owner([assign("r0", id("use")), assign("_e1_5", id("r0"))])), "read-before-store", "copy into another env slot escapes");
  assert.equal(verdict(owner([assign("a0", id("use"))])), "read-before-store", "a parameter is not a frame-local (arguments aliasing)");
});

test("closure-naming v2: a store through a once-defined register alias of the closure is accepted", () => {
  const aliased = (extra: readonly Stmt[]): Stmt[] => [
    { k: "decl", kind: "let", names: [SLOT] },
    fnDecl("helper", []),
    fnDecl("use", readsSlot()),
    expr(call(id("require"))),
    { k: "init", kind: "let", name: "helper2", value: id("helper") },
    ...extra,
    assign(SLOT, id("helper2")),
    { k: "return", arg: id("use") },
  ];
  assert.equal(verdict(aliased([])), "ok");
  assert.equal(verdict(aliased([assign("helper2", id("other"))])), "alias-store", "alias redefined");
  const b = aliased([]);
  b.splice(4, 1, { k: "init", kind: "let", name: "helper2", value: id("other") });
  assert.equal(verdict(b), "alias-store", "alias of another value");
  const body = aliased([]);
  const after = applyRenames(body, [renameOf(body)]);
  assert.deepEqual(check(body, after, ctx), { ok: true });
  assert.doesNotMatch(JSON.stringify(after), new RegExp(SLOT));
});

test("closure-naming v2: a register alias overwritten in the handler before any read is not a reader there", () => {
  const body = (handler: readonly Stmt[]): Stmt[] => [
    { k: "decl", kind: "let", names: [SLOT, "r0"] },
    fnDecl("helper", []),
    fnDecl("use", readsSlot()),
    assign("r0", id("use")),
    { k: "labeled", label: "L0", body: [{ k: "try", block: [expr(call(id("require"))), STORE, expr(call(id("r0"))), { k: "break", label: "L0" }], param: "e", handler }] },
  ];
  assert.equal(verdict(body([assign("r0", id("e")), expr(call(id("print"), id("r0"))), { k: "break", label: "L0" }])), "ok");
  assert.equal(verdict(body([expr(call(id("print"), id("r0")))])), "abrupt-before-store", "the alias is still live in the handler");
  const ifFirst: Stmt = { k: "if", test: id("e"), then: [{ k: "break", label: "L0" }], else: [] };
  assert.equal(verdict([...body([ifFirst, assign("r0", id("e"))]), expr(call(id("r0")))]), "abrupt-before-store", "a break can skip the overwrite");
});

// --- acceptance: fixtures 910-912 (decompile only; the T2 run needs the VM) ---
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { runTier, hbc2jsDecompiler } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";

const FIXTURES = ["910-closure-naming-escape-call", "911-closure-naming-escape-refusals", "912-closure-naming-try-block"];
const VERSIONS = [84, 94, 96, 98, 99];
const code = (f: string, v: number): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", f, `v${v}.hbc`))), { moduleName: f, resolveV98Ambiguity: true }).code;
/** The text of top-level source function `name` (4-space indent in the module wrapper). */
const fnText = (out: string, name: string): string => {
  const i = out.indexOf(`\n    function ${name}(`);
  assert.ok(i >= 0, `function ${name} not found`);
  const j = out.indexOf("\n    function ", i + 1);
  return out.slice(i, j < 0 ? undefined : j);
};

// v84/v94 store `var fmt`'s hoisted `undefined` into the slot first (two
// stores: the module half refuses); v96+ store once, through a register alias.
test("closure-naming v2: fixture 910 names a slot stored after require-style calls and a try", () => {
  for (const v of [96, 98, 99]) {
    const f = fnText(code(FIXTURES[0]!, v), "factory");
    assert.doesNotMatch(f, /_e\d+_\d+ = format2;/, `v${v} factory: slot store left:\n${f}`);
    if (v === 96) assert.match(f, /return format\(r4\) \+ "\/" \+ format\(r4 \+ 1\);/, `v${v} factory: both not renamed:\n${f}`);
  }
});

test("closure-naming v2: fixture 911 keeps `_eD_S` when a slot reader is passed, called or stored before the store", () => {
  for (const v of VERSIONS) {
    const out = code(FIXTURES[1]!, v);
    for (const [fn, name] of [["passed", "fmtName"], ["called", "shower"], ["stored", "valued"]] as const)
      assert.match(fnText(out, fn), new RegExp(`_e\\d+_\\d+ = ${name};`), `v${v} ${fn}: renamed a slot read before its store`);
  }
});

test("closure-naming v2: fixture 912 names a slot stored inside a top-level try, not when code after a caught throw reads it", () => {
  for (const v of VERSIONS) {
    const out = code(FIXTURES[2]!, v);
    const g = fnText(out, "guarded");
    assert.doesNotMatch(g, /_e\d+_\d+ = shown;/, `v${v} guarded: slot store left:\n${g}`);
    assert.match(g, /r\d+ = shown;|shown\(1\)/, `v${v} guarded: reader not renamed:\n${g}`);
    assert.match(fnText(out, "leaky"), /typeof _e\d+_\d+/, `v${v} leaky: renamed a slot a caught throw leaves undefined`);
  }
});

test("closure-naming v2: fixtures 910-912 are T2 PASS at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: FIXTURES, versions: VERSIONS });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.results.length >= 15, `only ${report.results.length} ran`);
});
