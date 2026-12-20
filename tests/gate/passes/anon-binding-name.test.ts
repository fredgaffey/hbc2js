// fix1090-1214 follow-up (docs/specs/passes/05-fn-naming.md section 4b): an
// anonymous function's hoisted binding `var _fnN = (0, function () {...})`
// takes the name of its one `X.key = _fnN` assignment site -- the evidence
// R4b used -- as the BINDING name only (`var v = (0, function () {...})`).
// The `(0, ...)` wrapper stays, so `.name` is still "" at runtime. Every case
// reads both the printed binding and `.name` back by running the output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { findHermesVm, runHermes } from "../../../src/harness/hermes-vm.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { printProgram } from "../../../src/passes/ast.ts";
import type { ModuleView } from "../../../src/passes/tree.ts";
import { check } from "../../../src/passes/fn-naming/check.ts";
import { match } from "../../../src/passes/fn-naming/match.ts";
import { rewrite } from "../../../src/passes/fn-naming/rewrite.ts";
import type { PassContext } from "../../../src/passes/types.ts";

const member = (obj: Expr, prop: string, computed = false): Expr => ({ k: "member", obj, prop: lit(prop), computed });
const assign = (target: Expr, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target, value } });
const fnDecl = (name: string, body: readonly Stmt[] = [{ k: "return", arg: lit("1") }]): Stmt => ({ k: "func", name, params: [], body });
const letInit = (name: string, value: Expr): Stmt => ({ k: "init", kind: "let", name, value });
const call = (callee: string, ...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id(callee), args } });

function fakeModule(names: Readonly<Record<number, string>>): ModuleView {
  return {
    functionCount: Math.max(0, ...Object.keys(names).map(Number)) + 1,
    functionName: (index: number): string => names[index] ?? "",
    isGlobalFunction: (index: number): boolean => index === 0,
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

/** Runs `before` through match/rewrite/check; returns the printed result. */
function run(before: readonly Stmt[], names: Readonly<Record<number, string>>): { readonly after: readonly Stmt[]; readonly text: string } {
  const module = fakeModule(names);
  const ctx = ctxFor(before, module);
  const m = match(before, ctx);
  assert.ok(m !== null);
  const after = rewrite(m);
  assert.deepEqual(check(before, after, ctx), { ok: true });
  return { after, text: printProgram(after) };
}

/** Evaluates `expr` after `list`, inside a function whose enclosing scope
 *  supplies `print` and a global-like `v` (the free reads some cases make). */
function evalIn(list: readonly Stmt[], expr: string): unknown {
  return new Function(`var print = () => {}, v = "v";\nreturn function () {\n${printProgram(list)}\nreturn (${expr});\n};`)()();
}

test("binding: `r0.v = _fn1` names the hoisted binding `v`; .name stays \"\"", () => {
  const before = [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1"))];
  const module = fakeModule({ 1: "" });
  const m = match(before, ctxFor(before, module));
  assert.ok(m !== null);
  assert.deepEqual(m.data, { renames: [{ stmtIndex: 0, n: 1, from: "_fn1", to: "v" }], nameOnly: [{ from: "_fn1", raw: "" }] });
  const { after, text } = run(before, { 1: "" });
  assert.match(text, /var v = \(0, function \(\) \{/);
  assert.match(text, /r0\.v = v;/);
  assert.doesNotMatch(text, /_fn1/);
  assert.equal(evalIn(after, "r0.v.name"), "");
  assert.equal(evalIn(after, "r0.v()"), 1);
});

test("binding: two anonymous functions keyed differently each get their own binding name", () => {
  const before = [fnDecl("_fn1"), fnDecl("_fn2"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "a"), id("_fn1")), assign(member(id("r0"), "b"), id("_fn2"))];
  const { after, text } = run(before, { 1: "", 2: "" });
  assert.match(text, /var a = \(0, function/);
  assert.match(text, /var b = \(0, function/);
  assert.deepEqual(evalIn(after, "[r0.a.name, r0.b.name]"), ["", ""]);
});

test("binding: the one assignment may sit in a nested block (the emitter's labelled blocks)", () => {
  const before = [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), { k: "if", test: id("r0"), then: [assign(member(id("r0"), "v"), id("_fn1"))], else: [] } as Stmt];
  const { after, text } = run(before, { 1: "" });
  assert.match(text, /var v = \(0, function/);
  assert.equal(evalIn(after, "r0.v.name"), "");
});

// Each refusal keeps the binding `_fn1` (still `.name` "").
const refusals: readonly (readonly [string, readonly Stmt[], Readonly<Record<number, string>>])[] = [
  ["the key is declared in the function", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), letInit("v", lit("2")), assign(member(id("r0"), "v"), id("_fn1"))], { 1: "" }],
  ["the key is a free read", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1")), call("print", id("v"))], { 1: "" }],
  ["the key is read in a nested function", [fnDecl("_fn1"), fnDecl("g", [{ k: "return", arg: id("v") }]), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1"))], { 1: "", 2: "g" }],
  ["two assignment sites", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "a"), id("_fn1")), assign(member(id("r0"), "b"), id("_fn1"))], { 1: "" }],
  ["a second read of the binding", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1")), call("print", id("_fn1"))], { 1: "" }],
  ["a self-reference inside its own body", [fnDecl("_fn1", [{ k: "return", arg: id("_fn1") }]), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1"))], { 1: "" }],
  ["a reserved-word key", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "default"), id("_fn1"))], { 1: "" }],
  ["an emitter-class key", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "r5"), id("_fn1"))], { 1: "" }],
  ["a literal-global key", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "undefined"), id("_fn1"))], { 1: "" }],
  ["a computed key", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v", true), id("_fn1"))], { 1: "" }],
  ["an identifier (not member) assignment", [fnDecl("_fn1"), { k: "decl", kind: "let", names: ["w"] }, assign(id("w"), id("_fn1"))], { 1: "" }],
  ["the binding is also written", [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1")), assign(id("_fn1"), lit("3"))], { 1: "" }],
  ["two anonymous functions under the same key", [fnDecl("_fn1"), fnDecl("_fn2"), letInit("r0", { k: "object", props: [] }), letInit("r1", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1")), assign(member(id("r1"), "v"), id("_fn2"))], { 1: "", 2: "" }],
  ["the key is a named function's recovered name", [fnDecl("_fn1"), fnDecl("_fn2"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1")), assign(member(id("r0"), "w"), id("_fn2"))], { 1: "", 2: "v" }],
];
for (const [why, before, names] of refusals) {
  test(`binding refused: ${why}`, () => {
    const { after, text } = run(before, names);
    assert.match(text, /var _fn1 = \(0, function/, text);
    assert.equal(evalIn(after, "typeof _fn1 === \"function\" ? _fn1.name : \"\""), "");
  });
}

test("binding: a NAMED name-only site (raw \"default\") keeps its `_fnN` binding even with a key write", () => {
  const before = [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), id("_fn1"))];
  const { after, text } = run(before, { 1: "default" });
  assert.match(text, /var _fn1 = \{"?default"?: function/, text);
  assert.equal(evalIn(after, "r0.v.name"), "default");
});

test("binding: an anonymous EXPRESSION site (no hoisted binding) is never renamed from a key write in its body", () => {
  const site: Expr = { k: "func", name: "_fn1", params: [], body: [assign(member(id("r0"), "w"), id("_fn1"))] };
  const before = [letInit("r0", { k: "object", props: [] }), assign(member(id("r0"), "v"), site)];
  const module = fakeModule({ 1: "" });
  const m = match(before, ctxFor(before, module));
  assert.deepEqual(m?.data.renames ?? [], []);
});

test("check refuses a forged binding rename onto a declared name", () => {
  const before = [fnDecl("_fn1"), letInit("r0", { k: "object", props: [] }), letInit("v", lit("2")), assign(member(id("r0"), "v"), id("_fn1"))];
  const module = fakeModule({ 1: "" });
  const ctx = ctxFor(before, module);
  const m = match(before, ctx);
  assert.ok(m !== null);
  const forged = rewrite({ ...m, data: { ...m.data, renames: [{ stmtIndex: 0, n: 1, from: "_fn1", to: "v" }] } });
  assert.equal(check(before, forged, ctx).ok, false);
});

// Fixture 1090 at every version: `o.v = function () {...}` reads back as the
// binding `v`, and the decompiled program still prints `anon` (.name "").
for (const version of [84, 94, 96, 98, 99]) {
  test(`fixture 1090 v${version}: binding \`v\`, output equals expected.txt`, () => {
    const dir = join(repoRoot(), "tests", "fixtures", "constructs", "1090-anon-fn-name-empty");
    const code = decompile(new Uint8Array(readFileSync(join(dir, `v${version}.hbc`))), { moduleName: "x", resolveV98Ambiguity: true }).code;
    assert.match(code, /var v = \(0, function \(\) \{/);
    const out: string[] = [];
    new Function("print", code)((...a: unknown[]) => out.push(a.join(" ")));
    assert.equal(out.join("\n") + "\n", readFileSync(join(dir, "expected.txt"), "utf8"));
  });
}

// Equivalence under the Hermes VM: the decompiled program prints what the
// fixture's own bytecode prints. 22 at v99 is the explicit regression case
// (an anonymous `.reduce` callback inside nested counters, fix1090-1214).
const vmCases: readonly (readonly [string, readonly number[]])[] = [
  ["22-nested-closures-counters", [99, 84, 94, 96, 98]],
  ["17-closure-loop-var", [99]],
  ["931-fn-name-captures-free-name", [99]],
  ["1090-anon-fn-name-empty", [99]],
  ["1091-anon-arrow-name-empty", [99]],
  ["1092-anon-fn-loop-created", [99]],
  ["1093-anon-fn-callback", [99]],
  ["1094-anon-fn-computed-key", [99]],
];
for (const [name, versions] of vmCases) {
  const dir = join(repoRoot(), "tests", "fixtures", "constructs", name);
  for (const v of versions) {
    test(`equivalence: ${name} v${v} decompiled prints the bytecode's trace under the Hermes VM`, (t) => {
      const vm = findHermesVm(v);
      if (vm === null || !existsSync(join(dir, `v${v}.hbc`))) return t.skip("no Hermes VM (tools/hermes-vm) or no .hbc");
      const reference = runHermes(vm.path, join(dir, `v${v}.hbc`)).lines.join("\n");
      const code = decompile(new Uint8Array(readFileSync(join(dir, `v${v}.hbc`))), { moduleName: name, resolveV98Ambiguity: true }).code;
      assert.doesNotMatch(code, /ISOLATED FAILURE/);
      const tmp = mkdtempSync(join(tmpdir(), "hbc2js-anonbind-"));
      try {
        const file = join(tmp, "out.js");
        writeFileSync(file, code);
        assert.equal(runHermes(vm.path, file).lines.join("\n"), reference);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
}
