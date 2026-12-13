// fix-closure-identity-2 (captures-free-name residual): the name-only
// rewrite class of `fn-naming` (docs/specs/passes/05-fn-naming.md section
// 4a). Unit tests on hand-built ASTs: the rewrite, its refusals, and its
// checker obligation; the printed result is run in node:vm to confirm
// `.name` and the free reference. The construct-fixture test at the end
// runs fixtures 880 and 931 through the wired pass (land3-1213).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { printProgram, unwrapNameOnly } from "../../../src/passes/ast.ts";
import { nameOnlyCheck, nameOnlyRefusal, nameOnlyRewrite } from "../../../src/passes/fn-naming/name-only.ts";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";

const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const call = (callee: Expr, args: readonly Expr[]): Expr => ({ k: "call", callee, args });
const ret = (arg: Expr): Stmt => ({ k: "return", arg });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const fnExpr = (name: string | null, params: readonly string[], body: readonly Stmt[]): Expr & { k: "func" } => ({ k: "func", name, params: params.map((n) => ({ name: n })), body });
const fnStmt = (name: string, params: readonly string[], body: readonly Stmt[]): Stmt => ({ k: "func", name, params: params.map((n) => ({ name: n })), body });
const print = (...args: Expr[]): Stmt => exprStmt(call(id("print"), args));

/** Runs a root list as a function body; returns the `print` lines. */
const run = (list: readonly Stmt[]): string => {
  const out: string[] = [];
  runInNewContext(`(function () {\n${printProgram(list)}\n})();`, { print: (...a: unknown[]) => out.push(a.map(String).join(" ")) });
  return out.join("\n");
};

// function _fn4(v) { return JSON.stringify(v); }, read as the global JSON.
const jsonBody: readonly Stmt[] = [ret(call(member(id("JSON"), "stringify"), [id("v")]))];

test("fix-closure-identity-2 name-only: a function expression gets .name without a binding", () => {
  const before: readonly Stmt[] = [
    { k: "init", kind: "var", name: "f", value: fnExpr("_fn4", ["v"], jsonBody) },
    print(member(id("f"), "name"), call(id("f"), [{ k: "array", elements: [lit("1")] }])),
  ];
  const sites = [{ from: "_fn4", raw: "JSON" }];
  assert.equal(nameOnlyRefusal(before, sites[0]!), null);
  const after = nameOnlyRewrite(before, sites);
  assert.match(printProgram(after), /\{JSON: function \(v\) \{[\s\S]*\}\}\.JSON/);
  assert.equal(run(before), "_fn4 [1]");
  assert.equal(run(after), "JSON [1]");
  assert.deepEqual(nameOnlyCheck(before, after, sites), { ok: true });
});

test("fix-closure-identity-2 name-only: a root declaration keeps its binding and runs before any statement", () => {
  const before: readonly Stmt[] = [
    { k: "comment", text: "fn#0" },
    { k: "init", kind: "var", name: "early", value: call(id("_fn3"), [lit("2")]) },
    fnStmt("_fn3", ["v"], jsonBody),
    print(member(id("_fn3"), "name"), id("early")),
  ];
  const sites = [{ from: "_fn3", raw: "JSON" }];
  assert.equal(nameOnlyRefusal(before, sites[0]!), null);
  const after = nameOnlyRewrite(before, sites);
  assert.equal(after.length, before.length);
  assert.equal(after[0]!.k, "comment");
  assert.ok(after[1]!.k === "init" && after[1]!.name === "_fn3", printProgram(after));
  assert.equal(run(before), "_fn3 2");
  assert.equal(run(after), "JSON 2");
  assert.deepEqual(nameOnlyCheck(before, after, sites), { ok: true });
  const d = runInNewContext(`(function () {\n${printProgram(after)}\nreturn Object.getOwnPropertyDescriptor(_fn3, "name");\n})()`, { print: () => {} });
  assert.deepEqual([d.writable, d.enumerable, d.configurable], [false, false, true]);
});

test("fix-closure-identity-2 name-only: refusals", () => {
  const expr = (body: readonly Stmt[]): readonly Stmt[] => [exprStmt(call(id("g"), [fnExpr("_fn5", [], body)]))];
  // An expression that calls itself by its own name: removing the name would unbind it.
  assert.equal(nameOnlyRefusal(expr([ret(call(id("_fn5"), []))]), { from: "_fn5", raw: "JSON" }), "self-reference");
  assert.equal(nameOnlyRefusal(expr([]), { from: "_fn5", raw: "__proto__" }), "proto-key");
  assert.equal(nameOnlyRefusal(expr([]), { from: "_fn5", raw: "_fn9" }), "emitter-name-class");
  assert.equal(nameOnlyRefusal(expr([]), { from: "_fn6", raw: "x" }), "not-a-function");
  // A reserved word is a fine property key: `{default: function () {}}.default`.
  assert.equal(nameOnlyRefusal(expr([]), { from: "_fn5", raw: "default" }), null);
});

test("fix-closure-identity-2 name-only: the checker refuses what the class never produces", () => {
  const before: readonly Stmt[] = [
    { k: "init", kind: "var", name: "early", value: call(id("_fn3"), []) },
    fnStmt("_fn3", [], jsonBody),
  ];
  const sites = [{ from: "_fn3", raw: "JSON" }];
  const good = nameOnlyRewrite(before, sites);
  assert.deepEqual(nameOnlyCheck(before, good, sites), { ok: true });
  // Unchanged output.
  assert.equal(nameOnlyCheck(before, before, sites).ok, false);
  // The var placed after a statement that reads it.
  assert.equal(nameOnlyCheck(before, [good[1]!, good[0]!], sites).ok, false);
  // A changed body.
  const tampered = nameOnlyRewrite([before[0]!, fnStmt("_fn3", [], [ret(lit("1"))])], sites);
  assert.equal(nameOnlyCheck(before, tampered, sites).ok, false);
  // A wrapper keyed with another name.
  assert.equal(nameOnlyCheck(before, nameOnlyRewrite(before, [{ from: "_fn3", raw: "Math" }]), sites).ok, false);
  // A binding introduced instead (the alpha-rename the class replaces).
  const renamed: readonly Stmt[] = [{ k: "init", kind: "var", name: "early", value: call(id("JSON"), []) }, fnStmt("JSON", [], jsonBody)];
  assert.equal(nameOnlyCheck(before, renamed, sites).ok, false);
});

// 880 (fnfree-1213) and 931 (triage-1213 note 1, the BUGS.md
// captures-free-name row): with the class wired into match/check, every
// `.name` prints the source name and the output equals expected.txt.
for (const fixture of ["880-fn-name-reads-own-global", "931-fn-name-captures-free-name", "1260-fn-name-non-identifier-key", "1261-fn-name-emitter-class"]) {
  test(`fix-closure-identity-2 / bugs-triage-1213 note 1: a function named after a binding its body reads keeps its name (${fixture})`, () => {
    const dir = join(repoRoot(), "tests", "fixtures", "constructs", fixture);
    const expected = readFileSync(join(dir, "expected.txt"), "utf8");
    for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
      const file = join(dir, `${version}.hbc`);
      assert.ok(existsSync(file), `${file} missing; run tests/fixtures/build.sh`);
      const code = decompile(new Uint8Array(readFileSync(file)), { resolveV98Ambiguity: true, passes: {} }).code;
      const out: string[] = [];
      runInNewContext(code, { print: (...a: unknown[]) => out.push(a.map(String).join(" ")) });
      assert.equal(out.join("\n") + "\n", expected, version);
    }
  });
}

// huntm-1214 (fixture 1260): a bytecode name that is not a usable binding --
// a reserved word (`class`, `yield`, `let`, `await`) or a non-IdentifierName
// key (`a-b`, `01`, `5`, `x y`, a lone surrogate) -- was refused
// (`reserved-word` / `unsafe-identifier`) and kept `.name` `_fnN`. It now
// takes the name-only class, the non-IdentifierName case through a quoted
// key: `{"a-b": function () {}}["a-b"]`.
test("huntm-1214 name-only: a non-IdentifierName key is quoted and keeps the exact .name", () => {
  const raw = "a-b\ud800\"\\";
  const before: readonly Stmt[] = [exprStmt(call(id("g"), [fnExpr("_fn5", [], [ret(lit("1"))])]))];
  const sites = [{ from: "_fn5", raw }];
  assert.equal(nameOnlyRefusal(before, sites[0]!), null);
  const after = nameOnlyRewrite(before, sites);
  assert.deepEqual(nameOnlyCheck(before, after, sites), { ok: true });
  const got: unknown[] = [];
  runInNewContext(`(function () {\n${printProgram(after)}\n})();`, { g: (f: () => unknown) => got.push(f.name, f()) });
  assert.deepEqual(got, [raw, 1]);
  // Still refused: the `__proto__` key, an emitter name class.
  assert.equal(nameOnlyRefusal(before, { from: "_fn5", raw: "__proto__" }), "proto-key");
  assert.equal(nameOnlyRefusal(before, { from: "_fn5", raw: "_fn9" }), "emitter-name-class");
});

// hunto-1214 (fixture 1261): a bytecode name spelling one of the emitter's
// own name classes (a register, label, env slot, catch binding, dispatch or
// scratch name) was refused (`emitter-name-class`) and kept `.name` `_fnN`.
// It now takes the name-only class through a quoted key, so the name only
// ever prints inside a string literal: `{"r0": function () {}}["r0"]`.
// `_fnN` stays refused: the split module's `scanFnIdentifiers` reads
// `_fn\d+` anywhere outside comments, string literals included.
test("hunto-1214 name-only: an emitter-name-class key is quoted and keeps the exact .name; _fnN stays refused", () => {
  for (const raw of ["r0", "r3_1", "L2", "_e1_0", "_exc0", "__state0", "__x", "__proto__x", "__"]) {
    const before: readonly Stmt[] = [exprStmt(call(id("g"), [fnExpr("_fn5", [], [ret(lit("1"))])]))];
    const sites = [{ from: "_fn5", raw }];
    assert.equal(nameOnlyRefusal(before, sites[0]!), null, raw);
    const after = nameOnlyRewrite(before, sites);
    const text = printProgram(after);
    assert.ok(text.includes(`{"${raw}": function () {`) && text.includes(`}}["${raw}"]`), text);
    // No identifier-position occurrence: every occurrence is quoted.
    assert.equal(text.split(raw).length - 1, text.split(`"${raw}"`).length - 1, text);
    assert.deepEqual(nameOnlyCheck(before, after, sites), { ok: true }, raw);
    const got: unknown[] = [];
    runInNewContext(`(function () {\n${text}\n})();`, { g: (f: () => unknown) => got.push(f.name, f()) });
    assert.deepEqual(got, [raw, 1], raw);
    const arg = after[0]!.k === "expr" && after[0]!.expr.k === "call" ? after[0]!.expr.args[0]! : null;
    assert.equal(arg === null ? null : unwrapNameOnly(arg)?.raw, raw);
  }
  const before: readonly Stmt[] = [exprStmt(call(id("g"), [fnExpr("_fn5", [], [])]))];
  for (const raw of ["_fn0", "_fn9", "_fn123"]) assert.equal(nameOnlyRefusal(before, { from: "_fn5", raw }), "emitter-name-class", raw);
  assert.equal(nameOnlyRefusal(before, { from: "_fn5", raw: "__proto__" }), "proto-key");
  // An ordinary IdentifierName still prints bare.
  assert.match(printProgram(nameOnlyRewrite(before, [{ from: "_fn5", raw: "rx" }])), /\{rx: function \(\) \{\s*\}\}\.rx/);
});
