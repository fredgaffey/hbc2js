// Fixture 1090 narrow part: fn-naming R4b (name from a `X.key = _fnN` member
// write when functionName is empty) is to be withdrawn, because an empty
// functionName means `.name` is "" (ES2024 13.15.2: no NamedEvaluation for a
// member target). Design: the fixture1090-narrow design note (section 2-4).
// Withdrawn (decision Q3). Acceptance fixture:
// tests/fixtures/constructs/1154-r4b-member-key-name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import type { ModuleView } from "../../../src/passes/tree.ts";
import { classifySite, match } from "../../../src/passes/fn-naming/match.ts";
import type { PassContext } from "../../../src/passes/types.ts";

const assignExpr = (target: Expr, value: Expr): Expr => ({ k: "assign", target, value });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });
const funcStmt = (name: string, body: readonly Stmt[]): Stmt => ({ k: "func", name, params: [], body });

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

test("R4b withdrawn: an empty-name function written once to `X.key` is not renamed, classified anonymous", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), exprStmt(assignExpr(member(id("r0"), "demo"), id("_fn1")))];
  const module = fakeModule({ 1: "" });
  // Merged with fix1090-1214 (section 4b): the binding may take the key, but the
  // function itself stays name-only with raw "", so `.name` is "".
  const m = match(before, ctxFor(before, module));
  assert.ok(m === null || m.data.nameOnly.every((s) => s.raw === ""));
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "anonymous" });
});

test("R4b withdrawn: the name-only route is not taken for an R4b key (key `JSON`, body reads global JSON)", () => {
  const body: readonly Stmt[] = [{ k: "return", arg: { k: "call", callee: member(id("JSON"), "stringify"), args: [] } }];
  const before: readonly Stmt[] = [funcStmt("_fn1", body), exprStmt(assignExpr(member(id("r0"), "JSON"), id("_fn1")))];
  const module = fakeModule({ 1: "" });
  const m = match(before, ctxFor(before, module));
  assert.ok(m === null || (!JSON.stringify(m.data).includes("\"to\":\"JSON\"") && m.data.nameOnly.every((s) => s.raw === "")));
});

test("R4b withdrawn: two writes of one _fnN to different keys are anonymous, not ambiguous-name", () => {
  const before: readonly Stmt[] = [funcStmt("_fn1", []), exprStmt(assignExpr(member(id("r0"), "a"), id("_fn1"))), exprStmt(assignExpr(member(id("r0"), "b"), id("_fn1")))];
  const module = fakeModule({ 1: "" });
  assert.deepEqual(classifySite(before, before, module, 0), { ok: false, reason: "anonymous" });
});

// Acceptance: the decompiled fixture 1154 prints expected.txt (each member-
// assigned function's `.name` is not its member key) at every version.
const fixtureDir = join(repoRoot(), "tests", "fixtures", "constructs", "1154-r4b-member-key-name");
for (const v of [84, 94, 96, 98, 99]) {
  test(`R4b withdrawn: 1154-r4b-member-key-name v${v} decompiled prints expected.txt`, () => {
    const code = decompile(new Uint8Array(readFileSync(join(fixtureDir, `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
    const lines: string[] = [];
    const print = (...a: unknown[]): void => void lines.push(a.map(String).join(" "));
    runInNewContext(code, { print });
    assert.equal(lines.join("\n") + "\n", readFileSync(join(fixtureDir, "expected.txt"), "utf8"));
  });
}
