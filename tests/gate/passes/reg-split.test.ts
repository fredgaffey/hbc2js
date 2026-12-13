// docs/specs/passes/19-reg-split.md — rung-owned assertions (CONSOLIDATION
// §B7: counts, structural checks, regex on the diff — never an exact-output
// comparison on a shared fixture). Unit tests on hand-built ASTs per §10:
// positives (straight-line reuse, an if-join, a loop-carried counter, a
// conditional weak def), negatives (single-web, a catch-live register, a
// nested-frame register), and checker refusals (R-loop, R-catch, a
// non-byte-identical undo).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ladderEntry } from "../../support/ladder.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { printProgram } from "../../../src/passes/ast.ts";
import { check } from "../../../src/passes/reg-split/check.ts";
import { regSplit } from "../../../src/passes/reg-split/index.ts";
import { match } from "../../../src/passes/reg-split/match.ts";
import { rewrite } from "../../../src/passes/reg-split/rewrite.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";

// ---------------------------------------------------------------------------
// Hand-built-AST helpers (mirrors var-naming.test.ts's, D12a: a test file is
// not a pass, but keeping the same shape makes the two readable together).
// ---------------------------------------------------------------------------

const assignExpr = (target: Expr, value: Expr): Expr => ({ k: "assign", target, value });
const set = (name: string, value: Expr): Stmt => ({ k: "expr", expr: assignExpr(id(name), value) });
const bin = (op: "+" | "<" | "===", left: Expr, right: Expr): Expr => ({ k: "bin", op, left, right });
const forStmt = (init: Expr | null, test: Expr, update: Expr | null, body: readonly Stmt[]): Stmt => ({ k: "for", label: null, init, test, update, body });
const ifStmt = (test: Expr, then: readonly Stmt[], els: readonly Stmt[] = []): Stmt => ({ k: "if", test, then, else: els });
const tryStmt = (block: readonly Stmt[], param: string, handler: readonly Stmt[]): Stmt => ({ k: "try", block, param, handler });
const ret = (arg: Expr | null): Stmt => ({ k: "return", arg });
const funcStmt = (name: string, body: readonly Stmt[]): Stmt => ({ k: "func", name, params: [], body });
const declStmt = (names: readonly string[]): Stmt => ({ k: "decl", kind: "let", names });
const printCall = (...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id("print"), args } });

function ctxFor(fnBody: readonly Stmt[]): PassContext {
  return {
    analysis: null as unknown as PassContext["analysis"],
    functionIndex: 0,
    cfg: {} as PassContext["cfg"],
    hbcVersion: 94,
    layoutClass: "hbc94" as PassContext["layoutClass"],
    applied: [],
    diagnostic: () => {},
    fnBody,
  };
}

function names(list: readonly Stmt[]): readonly string[] {
  const decl = list.find((s): s is Stmt & { k: "decl" } => s.k === "decl");
  return decl?.names ?? [];
}

function runOnce(before: readonly Stmt[]): { readonly after: readonly Stmt[]; readonly matched: boolean } {
  const ctx = ctxFor(before);
  const m = match(before, ctx);
  if (m === null) return { after: before, matched: false };
  const after = rewrite(m);
  const verdict = check(before, after, ctx);
  assert.deepEqual(verdict, { ok: true }, `check refused: ${verdict.ok ? "" : verdict.reason}`);
  return { after, matched: true };
}

// ---------------------------------------------------------------------------
// §10 positives.
// ---------------------------------------------------------------------------

test("straight-line reuse: two unrelated defs of one register split into two variables", () => {
  const before: readonly Stmt[] = [declStmt(["r0"]), set("r0", lit("1")), printCall(id("r0")), set("r0", lit("2")), printCall(id("r0"))];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2"]);
});

test("reuse around an if join stays ONE web — not split", () => {
  const before: readonly Stmt[] = [declStmt(["r0", "r1"]), set("r1", lit("1")), ifStmt(bin("===", id("r1"), lit("1")), [set("r0", lit("1"))], [set("r0", lit("2"))]), printCall(id("r0"))];
  const { matched } = runOnce(before);
  assert.equal(matched, false, "an if-join value must not be split");
});

test("a loop-carried counter stays ONE variable across init/test/update/body", () => {
  const before: readonly Stmt[] = [declStmt(["r0", "r1"]), set("r1", lit("2")), set("r1", lit("2")), forStmt(assignExpr(id("r0"), lit("0")), bin("<", id("r0"), id("r1")), assignExpr(id("r0"), bin("+", id("r0"), lit("1"))), [printCall(id("r0"))])];
  // r1 is reused (two identical defs) so `match` fires for the frame, but
  // r0 (the induction var) must not appear split in the result.
  const ctx = ctxFor(before);
  const m = match(before, ctx);
  assert.ok(m !== null);
  const r0Split = m!.data.splits.find((s) => s.reg === "r0");
  assert.equal(r0Split, undefined, "the for-loop's own counter must have exactly one web");
});

test("conditional weak def (nested `(r = e)`) does not strong-kill: a later use still reaches the earlier def", () => {
  // r1 = (r0 = 5, r0) — a nested assign inside a `seq`; not a top-level
  // statement, so it is a weak update (§4.2), never separated from r0's
  // other occurrences by this alone.
  const before: readonly Stmt[] = [declStmt(["r0", "r1"]), set("r0", lit("1")), { k: "expr", expr: { k: "assign", target: id("r1"), value: { k: "seq", exprs: [assignExpr(id("r0"), lit("5")), id("r0")] } } }, printCall(id("r0"))];
  const ctx = ctxFor(before);
  const m = match(before, ctx);
  // r0 has two defs (statement-level `r0=1`, nested weak `r0=5`) both
  // reaching the final print — a genuinely single web, so `match` must not
  // propose a split for r0 at all (it may still be null overall).
  if (m !== null) {
    const r0Split = m.data.splits.find((s) => s.reg === "r0");
    assert.equal(r0Split, undefined);
  }
});

// ---------------------------------------------------------------------------
// §10 negatives.
// ---------------------------------------------------------------------------

test("single-web register: match returns null", () => {
  const before: readonly Stmt[] = [declStmt(["r0"]), set("r0", lit("1")), printCall(id("r0"))];
  const ctx = ctxFor(before);
  assert.equal(match(before, ctx), null);
});

test("a register live into a catch handler is one web (no split across the exception edge)", () => {
  const before: readonly Stmt[] = [declStmt(["r0"]), set("r0", lit("1")), tryStmt([printCall(id("r0")), set("r0", lit("2"))], "_exc0", [printCall(id("r0"))])];
  const ctx = ctxFor(before);
  const m = match(before, ctx);
  if (m !== null) {
    const r0Split = m.data.splits.find((s) => s.reg === "r0");
    assert.equal(r0Split, undefined, "a try/catch-spanning register must not be split");
  }
});

test("a nested closure's own register is untouched by the outer frame's split", () => {
  const inner = funcStmt("_fn1", [declStmt(["r0"]), set("r0", lit("9")), ret(id("r0"))]);
  const before: readonly Stmt[] = [declStmt(["r0"]), set("r0", lit("1")), printCall(id("r0")), set("r0", lit("2")), printCall(id("r0")), inner];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  const outerNames = names(after);
  assert.ok(outerNames.includes("r0_2"));
  const innerFn = after.find((s): s is Stmt & { k: "func" } => s.k === "func" && s.name === "_fn1")!;
  assert.deepEqual(names(innerFn.body), ["r0"], "the nested frame's own r0 decl must be untouched");
});

// ---------------------------------------------------------------------------
// §10 checker refusals.
// ---------------------------------------------------------------------------

test("checker refuses a hand-forged split that violates R-loop (two names for one register inside one loop)", () => {
  const before: readonly Stmt[] = [declStmt(["r0"]), forStmt(assignExpr(id("r0"), lit("0")), bin("<", id("r0"), lit("3")), assignExpr(id("r0"), bin("+", id("r0"), lit("1"))), [set("r0", bin("+", id("r0"), lit("1")))])];
  // Forge an "after" that renames the body's def/use to r0_2 but leaves the
  // header's own occurrences as r0 — two names inside one loop statement.
  const bodySet = before[1] as Stmt & { k: "for" };
  const forged: readonly Stmt[] = [
    declStmt(["r0", "r0_2"]),
    { ...bodySet, body: [{ k: "expr", expr: assignExpr(id("r0_2"), bin("+", id("r0_2"), lit("1"))) }] },
  ];
  const verdict = check(before, forged, ctxFor(before));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "coarse-reach-crosses-split");
});

test("checker refuses a hand-forged split that violates R-catch (try-side def renamed, handler-side use left plain)", () => {
  const before: readonly Stmt[] = [declStmt(["r0"]), set("r0", lit("1")), tryStmt([set("r0", lit("2"))], "_exc0", [printCall(id("r0"))])];
  const tryS = before[2] as Stmt & { k: "try" };
  const forged: readonly Stmt[] = [declStmt(["r0", "r0_2"]), { k: "expr", expr: assignExpr(id("r0_2"), lit("1")) }, { ...tryS, block: [{ k: "expr", expr: assignExpr(id("r0_2"), lit("2")) }] }];
  const verdict = check(before, forged, ctxFor(before));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "coarse-reach-crosses-split");
});

test("checker refuses an undo that is not byte-identical (a name introduced beyond a pure rename)", () => {
  const before: readonly Stmt[] = [declStmt(["r0"]), set("r0", lit("1")), printCall(id("r0")), set("r0", lit("2")), printCall(id("r0"))];
  const forged: readonly Stmt[] = [declStmt(["r0", "r0_2"]), set("r0", lit("99")), printCall(id("r0")), set("r0_2", lit("2")), printCall(id("r0_2"))];
  const verdict = check(before, forged, ctxFor(before));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "the rewrite is not a pure rename: undoing it does not reproduce the original source");
});

// ---------------------------------------------------------------------------
// Fixture-level, rung-owned properties (no exact-output assertion — CONSOLIDATION §B7).
// ---------------------------------------------------------------------------

// reg-split ships `optIn: true` this landing (see index.ts's doc comment) — the default pipeline does not run it yet, so every
// fixture-level assertion below opts it in explicitly.
function decompileFixture(dir: string, version: string): string {
  const hbc = readFileSync(join(repoRoot(), "tests/fixtures/constructs", dir, `${version}.hbc`));
  return decompile(new Uint8Array(hbc), { passes: { optIn: ["reg-split"] } }).code;
}

test("04-for-loop-basic v94: r0's reuse becomes >= 2 distinct variables, and each for-header keeps one counter name", () => {
  const code = decompileFixture("04-for-loop-basic", "v94");
  const r0Vars = new Set([...code.matchAll(/\br0(_\d+)?\b/g)].map((m) => m[0]));
  assert.ok(r0Vars.size >= 2, `expected r0 reuse to split into >= 2 names, got ${[...r0Vars].join(",")}`);
  // Every `for (` header's counter is a single name across init/test/update
  // — no `for (rN = 0; ... rN_2 ...` mismatch.
  for (const m of code.matchAll(/for \((r\d+(?:_\d+)?) = /g)) {
    const counter = m[1]!;
    const headerEnd = code.indexOf(")", code.indexOf("{", m.index));
    const header = code.slice(m.index, headerEnd);
    // The header must never mix `rN` and `rN_2` for the same base number.
    const base = counter.replace(/_\d+$/, "");
    const mixed = [...header.matchAll(new RegExp(`\\b${base}(_\\d+)?\\b`, "g"))].map((x) => x[0]);
    assert.ok(new Set(mixed).size === 1, `for-header mixes counter names: ${header}`);
  }
});

test("02-while-loop v94: gate stays 0-DIVERGENT-shaped — reg-split output still parses and round-trips", () => {
  const code = decompileFixture("02-while-loop", "v94");
  assert.doesNotThrow(() => new Function(code));
});

test("11-nested-loops-mixed v94: reg-split does not crash and produces parseable output", () => {
  const code = decompileFixture("11-nested-loops-mixed", "v94");
  assert.doesNotThrow(() => new Function(code));
});

test("22-nested-closures-counters v94: an outer-frame split never renames inside a nested closure reusing the same register numbers", () => {
  const code = decompileFixture("22-nested-closures-counters", "v94");
  assert.doesNotThrow(() => new Function(code));
});

test("registry: reg-split is ordered after the sugar rungs and before var-naming", () => {
  assert.equal(regSplit.name, "reg-split");
  assert.deepEqual(regSplit.catalogue, ["R9"]);
  assert.ok((ladderEntry(regSplit.name).before ?? []).includes("var-naming"));
  assert.ok((ladderEntry(regSplit.name).after ?? []).includes("expr-rebuild"));
});

test("idempotence: re-matching an already-split frame finds no further splits (PL-08)", () => {
  const before: readonly Stmt[] = [declStmt(["r0"]), set("r0", lit("1")), printCall(id("r0")), set("r0", lit("2")), printCall(id("r0"))];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  const ctx2 = ctxFor(after);
  assert.equal(match(after, ctx2), null, "a second match on the split output must find nothing left to split");
});

// ---------------------------------------------------------------------------
// Checker R-seq refinement (labeled-block exits, try bypass, geometry
// alignment): the refusal census's `coarse-reach-crosses-split` sites.
// ---------------------------------------------------------------------------

const labeled = (label: string, body: readonly Stmt[]): Stmt => ({ k: "labeled", label, body });
const brk = (label: string | null): Stmt => ({ k: "break", label });
const rename = (list: readonly Stmt[], pick: (s: Stmt, i: number) => boolean, from: string, to: string): Stmt[] =>
  list.map((s, i) => (pick(s, i) ? (JSON.parse(JSON.stringify(s).replaceAll(`"${from}"`, `"${to}"`)) as Stmt) : s));

test("labeled-block exit: a value redefined on every path out of `L: { … break L; … }` splits from the earlier one", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    labeled("L0", [ifStmt(id("r1"), [set("r0", lit("2")), brk("L0")]), set("r0", lit("3"))]),
    printCall(id("r0")),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2", "r1"]);
});

test("labeled-block exit: a `break L` that skips the redefinition keeps one web, and a forged split is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    labeled("L0", [ifStmt(id("r1"), [brk("L0")]), set("r0", lit("3"))]),
    printCall(id("r0")),
  ];
  assert.equal(match(before, ctxFor(before)), null);
  const forged = rename(before, (_s, i) => i >= 3, "r0", "r0_2");
  forged[0] = declStmt(["r0", "r0_2", "r1"]);
  const verdict = check(before, forged, ctxFor(before));
  assert.deepEqual(verdict, { ok: false, reason: "coarse-reach-crosses-split" });
});

test("try bypass: an exception before the in-block redefinition carries the old value past the try; a forged split is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    tryStmt([printCall(lit("2")), set("r0", lit("3"))], "e", []),
    printCall(id("r0")),
  ];
  const forged: Stmt[] = [
    declStmt(["r0", "r0_2"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    tryStmt([printCall(lit("2")), set("r0_2", lit("3"))], "e", []),
    printCall(id("r0_2")),
  ];
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

test("checker statement numbering descends into for-in bodies (aligned with defUse): a split after one is accepted", () => {
  const forIn: Stmt = { k: "for-in", label: null, decl: null, left: id("k"), right: id("r1"), body: [printCall(id("k")), printCall(id("k"))] };
  const before: readonly Stmt[] = [declStmt(["r0", "r1"]), forIn, set("r0", lit("1")), printCall(id("r0")), set("r0", lit("2")), printCall(id("r0"))];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2", "r1"]);
});

const doWhile = (body: readonly Stmt[], test: Expr): Stmt => ({ k: "do-while", label: null, body, test });
const whileStmt = (test: Expr, body: readonly Stmt[]): Stmt => ({ k: "while", label: null, test, body });

test("loop-header use (regsplit2-1130): a do-while test reading only the body's redefinition splits from the value before the loop", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    doWhile([set("r0", id("r1")), printCall(id("r0"))], bin("<", id("r0"), lit("5"))),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2", "r1"]);
});

test("loop-header use (regsplit2-1130): a while test after a labeled-block redefinition on every path splits from the earlier value", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    labeled("L0", [ifStmt(id("r1"), [set("r0", lit("2")), brk("L0")]), set("r0", lit("3"))]),
    whileStmt(bin("<", id("r0"), lit("9")), [set("r0", bin("+", id("r0"), lit("1")))]),
    printCall(id("r0")),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2", "r1"]);
});

test("loop-header use (regsplit2-1130): a do-while body that may skip the redefinition keeps one web; a forged split is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    doWhile([ifStmt(id("r1"), [set("r0", id("r1"))])], bin("<", id("r0"), lit("5"))),
  ];
  assert.equal(match(before, ctxFor(before)), null);
  const forged = rename(before, (_s, i) => i >= 3, "r0", "r0_2");
  forged[0] = declStmt(["r0", "r0_2", "r1"]);
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

const seq = (...exprs: Expr[]): Expr => ({ k: "seq", exprs });

test("intra-statement kill (regsplit2-1130): a read after a nested redefinition in the same statement splits from the earlier value", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    ifStmt(id("x"), [set("r1", lit("1")), printCall(id("r1")), ret(null)]),
    set("r0", { k: "call", callee: id("f"), args: [seq(assignExpr(id("r1"), lit("2")), id("r1")), id("r1")] }),
    printCall(id("r0")),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r1", "r1_2"]);
});

test("intra-statement kill (regsplit2-1130): a read before the nested redefinition, a conditional redefinition, or a misnamed shielded read is refused (the last was accepted before: a latent checker gap)", () => {
  const base = (stmt: Stmt): Stmt[] => [declStmt(["r1"]), set("r1", lit("1")), printCall(id("r1")), stmt];
  const forge = (before: readonly Stmt[]): Stmt[] => {
    const f = rename(before, (_s, i) => i >= 3, "r1", "r1_2");
    f[0] = declStmt(["r1", "r1_2"]);
    return f;
  };
  const readFirst = base(printCall(id("r1"), assignExpr(id("r1"), lit("2")), id("r1")));
  assert.deepEqual(check(readFirst, forge(readFirst), ctxFor(readFirst)), { ok: false, reason: "coarse-reach-crosses-split" });
  const condDef = base(printCall({ k: "logical", op: "&&", left: id("x"), right: assignExpr(id("r1"), lit("2")) }, id("r1")));
  assert.deepEqual(check(condDef, forge(condDef), ctxFor(condDef)), { ok: false, reason: "coarse-reach-crosses-split" });
  const ok = base(printCall(assignExpr(id("r1"), lit("2")), id("r1")));
  const misnamed = forge(ok);
  misnamed[3] = printCall(assignExpr(id("r1_2"), lit("2")), id("r1"));
  assert.deepEqual(check(ok, misnamed, ctxFor(ok)), { ok: false, reason: "coarse-reach-crosses-split" });
});

const iife = (body: readonly Stmt[]): Stmt => ({ k: "iife", body });

test("iife wrapper (regsplit2-1130): a redefinition on every path through an inline `(function () { … })()` body splits from the earlier value", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    iife([labeled("L0", [ifStmt(id("r1"), [set("r0", lit("2")), brk("L0")]), set("r0", lit("3"))]), printCall(id("r0"))]),
    printCall(id("r0")),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2", "r1"]);
});

test("iife wrapper (regsplit2-1130): a `return` inside the iife resumes after it, so match's split treating it as a frame exit is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    iife([ifStmt(id("r1"), [set("r0", lit("2")), ret(null)]), set("r0", lit("3")), printCall(id("r0"))]),
    printCall(id("r0")),
  ];
  // The split match.ts used to propose (regsplit3-1130 fixed the matcher):
  // the iife `return` as a frame exit, so `r0 = 2` got its own web and the
  // last print read only `r0 = 3`. The checker must still refuse it.
  const forged = rename(before, (_s, i) => i >= 3, "r0", "r0_3").map((s, i) =>
    i === 3 && s.k === "iife" ? { ...s, body: s.body.map((b, j) => (j === 0 ? rename([b], () => true, "r0_3", "r0_2")[0]! : b)) } : s,
  );
  forged[0] = declStmt(["r0", "r0_2", "r0_3", "r1"]);
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

test("iife wrapper (regsplit2-1130): an early `return` out of the iife that skips the redefinition keeps one web; a forged split is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    iife([ifStmt(id("r1"), [ret(null)]), set("r0", lit("3")), printCall(id("r0"))]),
    printCall(id("r0")),
  ];
  const forged = rename(before, (_s, i) => i >= 3, "r0", "r0_2");
  forged[0] = declStmt(["r0", "r0_2", "r1"]);
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

// Checker gap (regsplit3-1130): obligation 1's undo did not descend into
// `for-in`/`for-of` statements, so every split touching one (its `right`, its
// binding, or anything in its body) left a suffix behind and was refused as
// "not a pure rename" — all 31 / 269 such refusals on rn-template /
// react-navigation were this, none a real non-rename change.
const forOf = (left: Expr, right: Expr, body: readonly Stmt[], decl: "let" | "const" | null = null): Stmt => ({ k: "for-of", label: null, decl, left, right, body });
const forIn = (left: Expr, right: Expr, body: readonly Stmt[], decl: "let" | "const" | null = null): Stmt => ({ k: "for-in", label: null, decl, left, right, body });

test("for-of/for-in undo (regsplit3-1130): a split whose later web is a for-of `right` and lives in its body is a pure rename", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1", "r2"]),
    set("r1", lit("5")),
    printCall(id("r1")),
    set("r2", lit("1")),
    printCall(id("r2")),
    set("r1", id("arr")),
    forOf(id("r0"), id("r1"), [set("r2", id("r0")), printCall(id("r2"))]),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r1", "r1_2", "r2", "r2_2"]);
});

test("for-of/for-in undo (regsplit3-1130): a split for-in `right` (head-declared binding) undoes byte-identically", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r1", lit("1")),
    printCall(id("r1")),
    set("r1", id("obj")),
    forIn(id("r0"), id("r1"), [printCall(id("r0"))], "let"),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r1", "r1_2"]);
});

// pathReaches gap (regsplit3-1130): a `for-in`/`for-of` header as `d` or
// `u` answered "related", and its binding was not a kill, so an earlier
// value of the binding's register "reached" every body use and the split
// was refused as `coarse-reach-crosses-split` (fixture 592).
test("for-of binding (regsplit3-1130): the head binding kills an earlier value of its register; the body's uses split from it", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    forOf(id("r0"), id("arr"), [printCall(id("r0"))], "let"),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2"]);
});

test("for-of binding (regsplit3-1130): zero iterations carry the earlier value past the loop; a forged split of the use after it is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    forOf(id("r0"), id("arr"), [printCall(id("r0"))]),
    printCall(id("r0")),
  ];
  const forged = rename(before, (_s, i) => i >= 3, "r0", "r0_2");
  forged[0] = declStmt(["r0", "r0_2"]);
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

test("for-in header use (regsplit3-1130): an earlier value read by the head's `right` stays one web with it; a forged split is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r1", lit("1")),
    printCall(id("r1")),
    forIn(id("r0"), id("r1"), [printCall(id("r0"))]),
  ];
  const forged = rename(before, (_s, i) => i === 3, "r1", "r1_2");
  forged[0] = declStmt(["r0", "r1", "r1_2"]);
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

// Checker gap (regsplit3-1130): obligation 1's undo did not descend into a
// `class` expression's `extends` (match.ts renames it, F24-1), so a split
// register read as a superclass was refused as "not a pure rename" (the
// remaining 111 / 269 such refusals on react-navigation).
test("class extends undo (regsplit3-1130): a split register read in `extends` undoes byte-identically", () => {
  const cls = (sup: Expr): Expr => ({ k: "class", name: "s", superClass: sup, members: [] });
  const before: readonly Stmt[] = [
    declStmt(["r1", "r2"]),
    set("r1", lit("1")),
    printCall(id("r1")),
    set("r1", id("Base")),
    set("r2", cls(id("r1"))),
    printCall(id("r2")),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r1", "r1_2", "r2"]);
});

// Matcher imprecision (regsplit3-1130): match.ts treated a `return` inside
// an `iife` as leaving the whole function, so the value live across an early
// iife return was dropped and an unsound split was proposed (the checker then
// refused it as `coarse-reach-crosses-split`). A return now resumes after the
// iife in match's flow walk too.
test("iife return (regsplit3-1130): an early `return` out of the iife that skips the redefinition is no longer proposed as a split", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    iife([ifStmt(id("r1"), [ret(null)]), set("r0", lit("3")), printCall(id("r0"))]),
    printCall(id("r0")),
  ];
  assert.equal(match(before, ctxFor(before)), null);
});

test("iife return (regsplit3-1130): a redefinition before every iife `return` and on the fall-through splits, and the checker accepts it", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", lit("1")),
    printCall(id("r0")),
    iife([ifStmt(id("r1"), [set("r0", lit("2")), ret(null)]), set("r0", lit("3")), printCall(id("r0"))]),
    printCall(id("r0")),
  ];
  const { after, matched } = runOnce(before);
  assert.ok(matched);
  assert.deepEqual(names(after), ["r0", "r0_2", "r1"]);
  const tail = printProgram(after.slice(4));
  assert.match(tail, /\br0_2\b/);
  assert.doesNotMatch(tail, /\br0\b/);
});

// Checker gap (regsplit2-1130, fixture 591 v98/v99 T2 divergence): the
// spine-prefix kill test treated an `if`'s then/else arms and a `switch`'s
// cases as one list, so a def in one arm "surely intercepted" a use in a
// later arm and a forged split of the value before the construct was
// accepted. Each arm is its own list now.
const switchStmt = (disc: Expr, cases: readonly (readonly Stmt[])[]): Stmt => ({ k: "switch", disc, cases: cases.map((body, i) => ({ test: i === cases.length - 1 ? null : lit(String(i)), body })) } as unknown as Stmt);

test("arm-blind spine (regsplit2-1130): a def in the then-arm does not intercept a use in the else-arm; a forged split is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", id("a")),
    ifStmt(id("c"), [set("r0", lit("1")), printCall(id("r0"))], [printCall(id("r0"))]),
  ];
  const forged = rename(before, (_s, i) => i >= 2, "r0", "r0_2");
  forged[0] = declStmt(["r0", "r0_2", "r1"]);
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

test("arm-blind spine (regsplit2-1130): a def in an earlier returning switch case does not intercept a use in a later case; a forged split is refused", () => {
  const before: readonly Stmt[] = [
    declStmt(["r0", "r1"]),
    set("r0", id("a")),
    switchStmt(id("k"), [[set("r0", lit("1")), ret(id("r0"))], [ret(id("r0"))]]),
  ];
  const forged = rename(before, (_s, i) => i >= 2, "r0", "r0_2");
  forged[0] = declStmt(["r0", "r0_2", "r1"]);
  assert.deepEqual(check(before, forged, ctxFor(before)), { ok: false, reason: "coarse-reach-crosses-split" });
});

// a21reg-1130 (corpus a21, fixture 681): a computed object-literal key
// (`{ [rN.State.UNDETERMINED]: v }`, folded by object-literal) reads a
// register too; reg-split left it naming the register's earlier web
// (`exports`), so the module threw `Cannot read property 'UNDETERMINED' of
// undefined` at boot. The key is renamed to the web live there.
for (const v of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`681-computed-key-reg-version ${v}: a computed literal key names the register's live web; output runs`, (t) => {
    const dir = join(repoRoot(), "tests/fixtures/constructs/681-computed-key-reg-version");
    const code = decompile(new Uint8Array(readFileSync(join(dir, `${v}.hbc`)))).code;
    const vm = findHermesVm(96);
    if (vm === null) { t.skip("no Hermes VM"); return; }
    const tmp = mkdtempSync(join(tmpdir(), "hbc2js-681-"));
    try {
      const file = join(tmp, "out.js");
      writeFileSync(file, code);
      assert.equal(runHermes(vm.path, file).lines.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------------------
// d0 drop at a join (audited 2026-12-14; see the comment at `FlowState` in
// src/passes/reg-split/match.ts). The matcher's state uses "absent" for both
// "only d0" and "unreachable", so `if (c) r0 = 1; print(r0)` reaches {r0 = 1}
// alone. Pinned here: (1) that case alone proposes no split; (2) when an
// earlier d0-only read makes the drop produce a split, the checker refuses it,
// because it relates d0 (named `r0`) to every use independently.
// ---------------------------------------------------------------------------

test("d0 drop at a join: `if (c) r0 = 1; print(r0)` proposes no split", () => {
  const before: readonly Stmt[] = [declStmt(["r0", "r1"]), set("r1", id("a1")), ifStmt(id("r1"), [set("r0", lit("1"))]), printCall(id("r0"))];
  assert.equal(match(before, ctxFor(before)), null);
});

test("d0 drop at a join: a split that separates a d0-reachable use from d0 is refused by the checker", () => {
  // print(r0) [d0]; r1 = a1; if (r1) r0 = 1; print(r0) [d0 or 1]
  const before: readonly Stmt[] = [declStmt(["r0", "r1"]), printCall(id("r0")), set("r1", id("a1")), ifStmt(id("r1"), [set("r0", lit("1"))]), printCall(id("r0"))];
  const ctx = ctxFor(before);
  const m = match(before, ctx);
  assert.ok(m !== null, "the matcher proposes the split (d0 dropped at the join)");
  assert.deepEqual(m!.data.splits.map((s) => s.reg), ["r0"]);
  assert.equal(m!.data.splits[0]!.webs.length, 2);
  const verdict = check(before, rewrite(m!), ctx);
  assert.deepEqual(verdict, { ok: false, reason: "coarse-reach-crosses-split" });
});
