// Invariant (findings row 10): printed output never declares a binding named
// after an intrinsic that emitted code references (Object.create, Reflect.apply,
// runtime helpers in src/runtime/helpers.ts, ...). Emitter lowerings rely on it.
// Corpus walk over every construct fixture binary, plus unit tests that both
// naming passes refuse to choose an intrinsic name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "@babel/parser";
import { cachedDecompile } from "../../support/decompiled.ts";
import { listFixtures } from "../../support/fixtures.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import type { ModuleView } from "../../../src/passes/tree.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { classifySite as varClassify } from "../../../src/passes/var-naming/match.ts";
import { classifySite as fnClassify, match as fnMatch } from "../../../src/passes/fn-naming/match.ts";

export const INTRINSICS: readonly string[] = [
  "Object", "Reflect", "Array", "Function", "Symbol", "Promise", "Error", "TypeError", "ReferenceError",
  "globalThis", "undefined", "Math", "JSON", "Map", "Set", "String", "WeakMap",
];

type Node = { type: string; [k: string]: unknown };

function patternNames(p: Node | null | undefined, out: string[]): void {
  if (p === null || p === undefined) return;
  switch (p.type) {
    case "Identifier": out.push(p.name as string); break;
    case "ObjectPattern": for (const q of p.properties as Node[]) patternNames(q.type === "RestElement" ? (q.argument as Node) : (q.value as Node), out); break;
    case "ArrayPattern": for (const q of p.elements as (Node | null)[]) patternNames(q, out); break;
    case "AssignmentPattern": patternNames(p.left as Node, out); break;
    case "RestElement": patternNames(p.argument as Node, out); break;
  }
}

/** Every name bound by a declaration anywhere in the tree. */
function declared(node: unknown, out: string[]): void {
  if (Array.isArray(node)) { for (const n of node) declared(n, out); return; }
  if (node === null || typeof node !== "object") return;
  const n = node as Node;
  if (typeof n.type === "string") {
    switch (n.type) {
      case "VariableDeclarator": patternNames(n.id as Node, out); break;
      case "FunctionDeclaration": case "FunctionExpression": case "ClassDeclaration": case "ClassExpression":
        if (n.id) patternNames(n.id as Node, out);
        if (n.params) for (const p of n.params as Node[]) patternNames(p, out);
        break;
      case "ArrowFunctionExpression": case "ObjectMethod": case "ClassMethod": case "ClassPrivateMethod":
        for (const p of n.params as Node[]) patternNames(p, out);
        break;
      case "CatchClause": patternNames(n.param as Node | null, out); break;
      case "ImportSpecifier": case "ImportDefaultSpecifier": case "ImportNamespaceSpecifier": patternNames(n.local as Node, out); break;
    }
  }
  for (const [k, v] of Object.entries(n)) if (k !== "loc" && k !== "start" && k !== "end") declared(v, out);
}

test("corpus: no construct fixture output declares an intrinsic name", () => {
  const bad: string[] = [];
  let binaries = 0;
  for (const fx of listFixtures({ group: "constructs" })) {
    for (const b of fx.binaries) {
      binaries++;
      const { code } = cachedDecompile(b.bytes());
      const ast = parse(code, { sourceType: "unambiguous", errorRecovery: true, allowReturnOutsideFunction: true });
      const names: string[] = [];
      declared(ast.program.body, names);
      for (const n of names) if (INTRINSICS.includes(n)) bad.push(`${fx.name} v${b.version}${b.variant}: ${n}`);
    }
  }
  assert.ok(binaries > 100, `walked ${binaries} binaries`);
  assert.deepEqual(bad, []);
});

// ---- unit: var-naming ------------------------------------------------------
const assign = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const member = (obj: Expr, prop: string): Expr => ({ k: "member", obj, prop: lit(prop), computed: false });

test("var-naming never chooses an intrinsic name from property evidence", () => {
  for (const name of INTRINSICS) {
    const before: readonly Stmt[] = [{ k: "decl", kind: "let", names: ["r0"] }, assign("r0", member(id("a1"), name)), { k: "return", arg: id("r0") }];
    const r = varClassify(before, "r0");
    assert.ok(!(r.ok && r.to === name), `var-naming chose ${name}`);
  }
});

// ---- unit: fn-naming -------------------------------------------------------
function fakeModule(fname: string): ModuleView {
  return {
    functionCount: 2,
    functionName: (i: number): string => (i === 1 ? fname : ""),
    isGlobalFunction: (i: number): boolean => i === 0,
    envSlotAccesses: () => [],
    depsVerdict: () => null,
  };
}

test("fn-naming never alpha-renames a function to an intrinsic name", () => {
  for (const name of INTRINSICS) {
    const before: readonly Stmt[] = [{ k: "func", name: "_fn1", params: [], body: [] }];
    const module = fakeModule(name);
    const r = fnClassify(before, before, module, 0);
    assert.ok(!r.ok, `fn-naming accepted ${name}`);
    const ctx = { analysis: null, functionIndex: 0, cfg: {}, hbcVersion: 94, layoutClass: "hbc94", fnBody: before, module } as unknown as PassContext;
    const m = fnMatch(before, ctx);
    const renames = (m?.data as { renames: readonly { to: string }[] } | undefined)?.renames ?? [];
    assert.ok(!renames.some((x) => x.to === name), `fn-naming renamed to ${name}`);
  }
});
