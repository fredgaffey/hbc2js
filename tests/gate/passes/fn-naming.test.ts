// docs/specs/passes/05-fn-naming.md — unit tests on hand-built ASTs (§7's
// checklist: one positive per rule; negatives for a reserved word, a name
// equal to an exposed global, two functions sharing a name, and the global
// function; a real `check` refusal), plus red->green on the fixture corpus
// at all five HBC versions and the .min/.obf tiers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { printProgram } from "../../../src/passes/ast.ts";
import type { ModuleView } from "../../../src/passes/tree.ts";
import { check } from "../../../src/passes/fn-naming/check.ts";
import { fnNaming } from "../../../src/passes/fn-naming/index.ts";
import { classifySite, match } from "../../../src/passes/fn-naming/match.ts";
import { rewrite } from "../../../src/passes/fn-naming/rewrite.ts";
import type { PassContext } from "../../../src/passes/types.ts";

// ---------------------------------------------------------------------------
// Hand-built-AST helpers.
// ---------------------------------------------------------------------------

const assignExpr = (target: Expr, value: Expr): Expr => ({ k: "assign", target, value });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const funcStmt = (name: string, body: readonly Stmt[], params: readonly string[] = []): Stmt => ({ k: "func", name, params: params.map((n) => ({ name: n })), body });
const initStmt = (name: string, value: Expr): Stmt => ({ k: "init", kind: "let", name, value });
const declStmt = (names: readonly string[]): Stmt => ({ k: "decl", kind: "let", names });

/** A minimal `ModuleView`: `names[n]` is `functionName(n)` (default `""`),
 *  `globalIndex` (default 0) is the sole index `isGlobalFunction` accepts. */
function fakeModule(names: Readonly<Record<number, string>>, globalIndex = 0): ModuleView {
  return {
    functionCount: Math.max(globalIndex, ...Object.keys(names).map(Number)) + 1,
    functionName: (index: number): string => names[index] ?? "",
    isGlobalFunction: (index: number): boolean => index === globalIndex,
    envSlotAccesses: (): readonly { readonly functionIndex: number; readonly offset: number }[] => [],
    depsVerdict: (): null => null,
  };
}

function ctxFor(fnBody: readonly Stmt[], module: ModuleView): PassContext {
  return {
    analysis: null as unknown as PassContext["analysis"],
    functionIndex: 0,
    cfg: {} as PassContext["cfg"],
    hbcVersion: 94,
    layoutClass: "hbc94" as PassContext["layoutClass"],
    applied: [],
    diagnostic: () => {},
    fnBody,
    module,
  };
}

// ---------------------------------------------------------------------------
// §4 condition 2 — evidence from `functionName` directly.
// ---------------------------------------------------------------------------

test("positive: functionName evidence renames a top-level function, and every reference to it", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", [{ k: "return", arg: lit("1") }]), exprStmt(assignExpr(member(id("globalThis"), "demo"), id("_fn1")))];
  const module = fakeModule({ 1: "demo" });
  const ctx = ctxFor(before, module);
  const m = match(before, ctx);
  assert.ok(m !== null);
  assert.deepEqual(m.data, { renames: [{ stmtIndex: 0, n: 1, from: "_fn1", to: "demo" }], nameOnly: [] });
  const after = rewrite(m);
  assert.deepEqual(after, [funcStmt("demo", [{ k: "return", arg: lit("1") }]), exprStmt(assignExpr(member(id("globalThis"), "demo"), id("demo")))]);
  assert.deepEqual(check(before, after, ctx), { ok: true });
});

test("positive: a recursive self-reference inside the function's own body is renamed too", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", [{ k: "return", arg: { k: "call", callee: id("_fn1"), args: [] } }])];
  const module = fakeModule({ 1: "fact" });
  const ctx = ctxFor(before, module);
  const m = match(before, ctx);
  assert.ok(m !== null);
  const after = rewrite(m);
  assert.deepEqual(after, [funcStmt("fact", [{ k: "return", arg: { k: "call", callee: id("fact"), args: [] } }])]);
  assert.deepEqual(check(before, after, ctx), { ok: true });
});

// ---------------------------------------------------------------------------
// Anonymous functions (fix1090-1214, spec 05 section 4a): R4b is gone; an
// empty bytecode name goes to the name-only class as `(0, function () {...})`.
// ---------------------------------------------------------------------------

const anonFn = (body: readonly Stmt[] = []): Expr => ({ k: "func", name: null, params: [], body });
const wrapped = (fn: Expr): Expr => ({ k: "seq", exprs: [lit("0"), fn] });

/** `.name` of the function `expr` (printed) evaluates to, read in Node. */
function runtimeName(list: readonly Stmt[], expr: string): string {
  return new Function(`${printProgram(list)}\nreturn (${expr}).name;`)() as string;
}

test("anonymous: a `X.key = _fnN` member write no longer names the function (R4b dropped); it stays anonymous through the name-only class, the key naming only its binding (section 4b)", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), initStmt("r0", { k: "object", props: [] }), exprStmt(assignExpr(member(id("r0"), "demo"), id("_fn1")))];
  const module = fakeModule({ 1: "" });
  const ctx = ctxFor(before, module);
  const m = match(before, ctx);
  assert.ok(m !== null);
  assert.deepEqual(m.data, { renames: [{ stmtIndex: 0, n: 1, from: "_fn1", to: "demo" }], nameOnly: [{ from: "_fn1", raw: "" }] });
  const after = rewrite(m);
  assert.deepEqual(after[0], { k: "init", kind: "var", name: "demo", value: wrapped(anonFn()) });
  assert.deepEqual(check(before, after, ctx), { ok: true });
  assert.equal(runtimeName(before, "r0.demo"), "_fn1", "the red shape: the declaration names it");
  assert.equal(runtimeName(after, "r0.demo"), "");
});

test("anonymous: an `init` read of the binding (`let helper = _fn1`) keeps the function anonymous, not `helper`", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), initStmt("helper", id("_fn1")), exprStmt({ k: "call", callee: id("helper"), args: [] })];
  const module = fakeModule({ 1: "" });
  const ctx = ctxFor(before, module);
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "anonymous" });
  const m = match(before, ctx);
  assert.ok(m !== null);
  const after = rewrite(m);
  assert.deepEqual(check(before, after, ctx), { ok: true });
  assert.equal(runtimeName(after, "helper"), "");
});

test("anonymous: an expression site in a call argument prints as the bare function, one under an identifier assignment keeps the wrapper", () => {
  const site = (body: readonly Stmt[]): Expr => ({ k: "func", name: "_fn1", params: [], body });
  const before: readonly Stmt[] = [
    declStmt(["x"]),
    exprStmt({ k: "call", callee: member(id("Math"), "max"), args: [site([{ k: "return", arg: lit("1") }])] }),
    exprStmt(assignExpr(id("x"), { k: "func", name: "_fn2", params: [], body: [] })),
  ];
  const module = fakeModule({ 1: "", 2: "" });
  const ctx = ctxFor(before, module);
  const m = match(before, ctx);
  assert.ok(m !== null);
  const after = rewrite(m);
  assert.deepEqual(after[1], exprStmt({ k: "call", callee: member(id("Math"), "max"), args: [anonFn([{ k: "return", arg: lit("1") }])] }));
  assert.deepEqual(after[2], exprStmt(assignExpr(id("x"), wrapped(anonFn()))));
  assert.deepEqual(check(before, after, ctx), { ok: true });
  assert.equal(runtimeName(after, "x"), "");
});

test("anonymous: check refuses an `after` that drops the wrapper where NamedEvaluation applies (`x = function () {}` names it `x`)", () => {
  const before: readonly Stmt[] = [declStmt(["x"]), exprStmt(assignExpr(id("x"), { k: "func", name: "_fn2", params: [], body: [] }))];
  const module = fakeModule({ 2: "" });
  const ctx = ctxFor(before, module);
  const bad: readonly Stmt[] = [declStmt(["x"]), exprStmt(assignExpr(id("x"), anonFn()))];
  assert.equal(runtimeName(bad, "x"), "x");
  assert.equal(check(before, bad, ctx).ok, false);
});

// ---------------------------------------------------------------------------
// §7 refusals.
// ---------------------------------------------------------------------------

test("global-function: fn#0 is never renamed even with perfectly good evidence", () => {
  const before: readonly Stmt[] = [funcStmt("_fn0", [])];
  const module = fakeModule({ 0: "global" }, 0);
  assert.equal(match(before, ctxFor(before, module)), null);
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "global-function" });
});

test("unsafe-identifier: functionName is not a valid identifier", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", [])];
  const module = fakeModule({ 1: "123bad" });
  // Never alpha-renamed; the name-only class (spec 05 section 4a) takes it
  // instead (huntm-1214, fixture 1260).
  assert.deepEqual(match(before, ctxFor(before, module))?.data, { renames: [], nameOnly: [{ from: "_fn1", raw: "123bad" }] });
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "unsafe-identifier" });
});

test("reserved-word: functionName is a reserved word", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", [])];
  const module = fakeModule({ 1: "class" });
  // Never alpha-renamed; the name-only class (spec 05 section 4a) takes it
  // instead (huntm-1214, fixture 1260).
  assert.deepEqual(match(before, ctxFor(before, module))?.data, { renames: [], nameOnly: [{ from: "_fn1", raw: "class" }] });
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "reserved-word" });
});

test("emitter-name-class: functionName collides with a synthetic name shape", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", [])];
  const module = fakeModule({ 1: "_e1_0" });
  // Never alpha-renamed; the name-only class takes it as a quoted key
  // (hunto-1214, fixture 1261) -- except `_fnN`, which stays refused.
  assert.deepEqual(match(before, ctxFor(before, module))?.data, { renames: [], nameOnly: [{ from: "_fn1", raw: "_e1_0" }] });
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "emitter-name-class" });
  const fnN = fakeModule({ 1: "_fn7" });
  assert.equal(match(before, ctxFor(before, fnN)), null);
  assert.deepEqual(classifySite(before, before, fnN, 0), { ok: false, reason: "emitter-name-class" });
});

test("captures-free-name: functionName equals a name already free (exposed by global-access) in the function", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), exprStmt({ k: "call", callee: { k: "ident", name: "print", global: true }, args: [] })];
  const module = fakeModule({ 1: "print" });
  // Spec 05 section 4a (land3-1213): no alpha-rename; the refused candidates go to the name-only class instead.
  const m = match(before, ctxFor(before, module));
  assert.deepEqual(m?.data.renames, []);
  assert.ok((m?.data.nameOnly.length ?? 0) > 0);
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "captures-free-name" });
});

test("already-declared: functionName equals a name declared elsewhere in the function", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), declStmt(["helper"])];
  const module = fakeModule({ 1: "helper" });
  assert.equal(match(before, ctxFor(before, module)), null);
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "already-declared" });
});

test("duplicate-name: two _fnN entries in the same list would claim the same raw name — both refused", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), funcStmt("_fn2", [])];
  const module = fakeModule({ 1: "helper", 2: "helper" });
  // Spec 05 section 4a (land3-1213): no alpha-rename; the refused candidates go to the name-only class instead.
  const m = match(before, ctxFor(before, module));
  assert.deepEqual(m?.data.renames, []);
  assert.ok((m?.data.nameOnly.length ?? 0) > 0);
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "duplicate-name" });
  assert.deepEqual(classifySite(before, before, module, 1), { ok: false, reason: "duplicate-name" });
});

test("match picks the first qualifying candidate when an earlier one is refused", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), funcStmt("_fn2", [])];
  const module = fakeModule({ 1: "class", 2: "demo" }); // fn1 is a reserved word, fn2 qualifies
  const m = match(before, ctxFor(before, module));
  assert.ok(m !== null);
  assert.equal(m.data.renames.length, 1);
  assert.equal(m.data.renames[0]!.n, 2);
  assert.equal(m.data.renames[0]!.to, "demo");
});

// ---------------------------------------------------------------------------
// A real `check` refusal (not a stubbed check).
// ---------------------------------------------------------------------------

test("check refuses a hand-crafted `after` that renamed the func statement but left a reference untouched", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), exprStmt(assignExpr(member(id("globalThis"), "demo"), id("_fn1")))];
  const wronglyRewrittenAfter: readonly Stmt[] = [funcStmt("demo", []), exprStmt(assignExpr(member(id("globalThis"), "demo"), id("_fn1")))];
  const module = fakeModule({ 1: "demo" });
  const ctx = ctxFor(before, module);
  const verdict = check(before, wronglyRewrittenAfter, ctx);
  assert.equal(verdict.ok, false);
});

test("check refuses an `after` that introduces the target name at the wrong statement (a statement count changed)", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), exprStmt(assignExpr(member(id("globalThis"), "demo"), id("_fn1")))];
  const wronglyRewrittenAfter: readonly Stmt[] = [funcStmt("demo", []), exprStmt(assignExpr(member(id("globalThis"), "demo"), id("demo"))), exprStmt(id("demo"))];
  const module = fakeModule({ 1: "demo" });
  const verdict = check(before, wronglyRewrittenAfter, ctxFor(before, module));
  assert.equal(verdict.ok, false);
});

// ---------------------------------------------------------------------------
// PL-08 idempotence, and the root-list-only site restriction.
// ---------------------------------------------------------------------------

test("PL-08: fn-naming reaches a fixed point on its own output", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), exprStmt(assignExpr(member(id("globalThis"), "demo"), id("_fn1")))];
  const module = fakeModule({ 1: "demo" });
  const ctx = ctxFor(before, module);
  const m = match(before, ctx);
  assert.ok(m !== null);
  const after = rewrite(m);
  assert.equal(match(after, ctxFor(after, module)), null);
});

test("a nested func's own body is never itself a site: match returns null unless the list is exactly ctx.fnBody", () => {
  const inner: readonly Stmt[] = [funcStmt("_fn2", [])];
  const before: readonly Stmt[] = [funcStmt("_fn1", inner)];
  const module = fakeModule({ 1: "outer", 2: "inner" });
  // `ctx.fnBody` is the *outer* list; calling `match` directly on the nested
  // `inner` list must refuse, even though `inner` itself has a qualifying
  // candidate — the driver enumerates it separately, under its own context.
  assert.equal(match(inner, ctxFor(before, module)), null);
});

// ---------------------------------------------------------------------------
// §7 corpus fixtures — red -> green, and a full safety sweep.
// ---------------------------------------------------------------------------

const VERSIONS = [84, 94, 96, 98, 99];
const VARIANTS = ["", ".min", ".obf"];

function loadFixture(name: string, version: number, variant: string): Uint8Array {
  return new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", name, `v${version}${variant}.hbc`)));
}

function survivingFnTokens(code: string): number {
  return (code.match(/\b_fn\d+\b/g) ?? []).length;
}

// Safety property (PL-05-style): across every target, version and variant,
// turning fn-naming on never crashes and never *increases* the number of
// surviving `_fnN` tokens.
for (const target of fnNaming.targets) {
  for (const version of VERSIONS) {
    for (const variant of VARIANTS) {
      test(`safe: ${target} v${version}${variant} never crashes and never adds an _fnN token`, () => {
        const bytes = loadFixture(target, version, variant);
        const without = decompile(bytes, { moduleName: target, resolveV98Ambiguity: true, passes: { skip: ["fn-naming"] } }).code;
        const withRung = decompile(bytes, { moduleName: target, resolveV98Ambiguity: true, passes: {} }).code;
        assert.ok(survivingFnTokens(withRung) <= survivingFnTokens(without), `expected no more _fnN tokens with fn-naming on for ${target} v${version}${variant}`);
      });
    }
  }
}

// Red->green: at v94, base variant, every named function this rung has
// evidence for is recovered, and no `_fnN` token remains for it.
test("red->green: 19-var-hoisting v94 recovers demo and hoistedFn", () => {
  const code = decompile(loadFixture("19-var-hoisting", 94, ""), { moduleName: "x" }).code;
  assert.match(code, /function demo\(/);
  assert.match(code, /function hoistedFn\(/);
  assert.doesNotMatch(code, /\b_fn[1-9]\d*\b/, "only the global function (_fn0) should remain unrenamed");
});

test("red->green: 21-iife-closures v94 recovers increment/decrement/reset/value/selfRef; the anonymous IIFE stays _fn1", () => {
  const code = decompile(loadFixture("21-iife-closures", 94, ""), { moduleName: "x" }).code;
  for (const name of ["increment", "decrement", "reset", "value", "selfRef"]) {
    assert.match(code, new RegExp(`function ${name}\\(`), `expected function ${name}(`);
  }
  assert.doesNotMatch(code, /\b_fn[2-6]\b/, "fn#2..6 all have functionName evidence and should be renamed");
  assert.match(code, /\b_fn1\b/, "the outer IIFE (fn#1) is genuinely anonymous and should stay _fn1");
});

test("red->green: 22-nested-closures-counters v94 recovers named function expressions; the anonymous .reduce callback stays anonymous (no `_fn6` name, fix1090-1214)", () => {
  const code = decompile(loadFixture("22-nested-closures-counters", 94, ""), { moduleName: "x" }).code;
  for (const name of ["makeCounter", "step", "makeAccumulatorFactory", "makeAccumulator", "accumulate"]) {
    assert.match(code, new RegExp(`function ${name}\\(`), `expected function ${name}(`);
  }
  assert.doesNotMatch(code, /\b_fn[1-5]\b/);
  assert.doesNotMatch(code, /\b_fn6\b/, "the anonymous .reduce callback (fn#6) must not carry a `_fn6` name: its `.name` is \"\"");
});

test("safety: 17-closure-loop-var v94 has no name evidence anywhere: every closure stays anonymous (fix1090-1214), no `function _fnN` survives", () => {
  const withRung = decompile(loadFixture("17-closure-loop-var", 94, ""), { moduleName: "x" }).code;
  assert.doesNotMatch(withRung, /function _fn[1-9]\d*\b/, "an anonymous function must not be printed with a `_fnN` name");
  assert.match(withRung, /\(0, function \(/, "the closure created per iteration and assigned to a register keeps the comma wrapper");
});

// ---------------------------------------------------------------------------
// integrate-1218 (fixture 1852): a declaration inside an emitter `iife`
// statement is renamed (binding rename only), its binder the iife's scope.
// ---------------------------------------------------------------------------

const iife = (body: readonly Stmt[]): Stmt => ({ k: "iife", body });
const wrappedBody = (extra: readonly Stmt[] = []): readonly Stmt[] => [declStmt(["r5"]), iife([...extra, funcStmt("_fn3", []), exprStmt(assignExpr(id("r5"), id("_fn3")))]), exprStmt(assignExpr(member(id("globalThis"), "a"), id("r5")))];

test("iife-wrapped: a declaration in an emitter iife body gets its bytecode name, and check accepts it", () => {
  const before = wrappedBody();
  const ctx = ctxFor(before, fakeModule({ 3: "C" }));
  const m = match(before, ctx);
  assert.ok(m !== null);
  assert.deepEqual(m.data, { renames: [{ stmtIndex: 1, n: 3, from: "_fn3", to: "C" }], nameOnly: [] });
  const after = rewrite(m);
  assert.deepEqual(after, [declStmt(["r5"]), iife([funcStmt("C", []), exprStmt(assignExpr(id("r5"), id("C")))]), before[2]]);
  assert.deepEqual(check(before, after, ctx), { ok: true });
});

test("iife-wrapped: refused when the iife body already declares the name", () => {
  const before = wrappedBody([declStmt(["C"])]);
  assert.equal(match(before, ctxFor(before, fakeModule({ 3: "C" }))), null);
});

test("iife-wrapped: refused when the iife body reads an outer binding of the name", () => {
  const before: readonly Stmt[] = [initStmt("C", lit("1")), ...wrappedBody([exprStmt(assignExpr(id("r5"), id("C")))])];
  assert.equal(match(before, ctxFor(before, fakeModule({ 3: "C" }))), null);
});

test("iife-wrapped: two wrapped declarations wanting the same name are both refused, and neither goes name-only", () => {
  const before: readonly Stmt[] = [...wrappedBody(), iife([funcStmt("_fn4", []), exprStmt(assignExpr(id("r5"), id("_fn4")))])];
  assert.equal(match(before, ctxFor(before, fakeModule({ 3: "C", 4: "C" }))), null);
});

test("iife-wrapped: a wrapped declaration the binding rename refuses is never routed to the name-only class", () => {
  const before = wrappedBody([declStmt(["C"])]);
  const m = match(before, ctxFor(before, fakeModule({ 3: "" })));
  assert.equal(m, null);
});

test("iife-wrapped: a declaration nested in a plain function body (not an iife) is not a candidate of this list", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", [funcStmt("_fn2", []), { k: "return", arg: id("_fn2") }]), exprStmt(assignExpr(member(id("globalThis"), "a"), id("_fn1")))];
  const m = match(before, ctxFor(before, fakeModule({ 1: "outer", 2: "inner" })));
  assert.ok(m !== null);
  assert.deepEqual(m.data.renames.map((r) => r.to), ["outer"]);
});

test("iife-wrapped: check refuses a wrapped rename whose new name an inner read already resolves elsewhere", () => {
  const before: readonly Stmt[] = [initStmt("C", lit("1")), ...wrappedBody([exprStmt(assignExpr(id("r5"), id("C")))])];
  const after: readonly Stmt[] = [before[0]!, before[1]!, iife([exprStmt(assignExpr(id("r5"), id("C"))), funcStmt("C", []), exprStmt(assignExpr(id("r5"), id("C")))]), before[3]!];
  assert.equal(check(before, after, ctxFor(before, fakeModule({ 3: "C" }))).ok, false);
});

test("iife-wrapped: an iife nested in an iife is followed (the declaration's binder is the inner iife)", () => {
  const before: readonly Stmt[] = [declStmt(["r5"]), iife([iife([funcStmt("_fn3", []), exprStmt(assignExpr(id("r5"), id("_fn3")))])]), exprStmt(assignExpr(member(id("globalThis"), "a"), id("r5")))];
  const ctx = ctxFor(before, fakeModule({ 3: "C" }));
  const m = match(before, ctx);
  assert.ok(m !== null);
  assert.deepEqual(m.data.renames.map((r) => r.to), ["C"]);
  assert.deepEqual(check(before, rewrite(m), ctx), { ok: true });
});

test("iife-wrapped: an outer binding of the name the iife never reads does not block it (the iife's scope is the binder, not the root)", () => {
  const before: readonly Stmt[] = [declStmt(["C"]), exprStmt(assignExpr(id("C"), lit("1"))), ...wrappedBody()];
  const ctx = ctxFor(before, fakeModule({ 3: "C" }));
  const m = match(before, ctx);
  assert.ok(m !== null);
  assert.deepEqual(m.data.renames.map((r) => r.to), ["C"]);
  assert.deepEqual(check(before, rewrite(m), ctx), { ok: true });
});

test("iife-wrapped: an anonymous wrapped declaration is left alone (no name-only rewrite outside the root list)", () => {
  const before = wrappedBody();
  assert.equal(match(before, ctxFor(before, fakeModule({ 3: "" }))), null);
});
