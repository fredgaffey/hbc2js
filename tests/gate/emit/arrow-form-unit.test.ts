// Pure unit tests for src/emit/arrow-form.ts demotion logic and the printer's
// arrow/function choice (design arrows-as-arrows, mutation check arrows-1214).
// Hand-built ASTs only: no bytecode, no VM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { arrowDemotion, arrowListDemotions } from "../../../src/emit/arrow-form.ts";
import { printProgram } from "../../../src/emit/print.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";

type FnStmt = Extract<Stmt, { k: "func" }>;
type FnExpr = Extract<Expr, { k: "func" }>;

const ret = (arg: Expr): Stmt => ({ k: "return", arg });
const ident = (name: string): Expr => ({ k: "ident", name });
const fnS = (name: string, body: Stmt[], extra: Partial<FnStmt> = {}): FnStmt => ({ k: "func", name, params: [], body, arrow: true, ...extra }) as FnStmt;
const fnE = (name: string | null, body: Stmt[], extra: Partial<FnExpr> = {}): FnExpr => ({ k: "func", name, params: [], body, arrow: true, ...extra }) as FnExpr;
const ONE = ret({ k: "lit", text: "1" });

test("arrowDemotion: each own-frame read has its own reason", () => {
  assert.equal(arrowDemotion(fnS("a", [ONE], { arrow: undefined } as unknown as Partial<FnStmt>)), "not-arrow");
  assert.equal(arrowDemotion(fnS("a", [ONE])), null);
  assert.equal(arrowDemotion(fnS("a", [ONE], { generator: true })), "generator-or-async");
  assert.equal(arrowDemotion(fnS("a", [ONE], { async: true })), "generator-or-async");
  assert.equal(arrowDemotion(fnE(null, [ONE], { sameFrame: true } as unknown as Partial<FnExpr>)), "generator-or-async");
  assert.equal(arrowDemotion(fnS("a", [ret({ k: "this" })])), "own-this");
  assert.equal(arrowDemotion(fnS("a", [ret({ k: "argumentsObject" })])), "own-arguments");
  assert.equal(arrowDemotion(fnS("a", [ret(ident("arguments"))])), "own-arguments");
  assert.equal(arrowDemotion(fnS("a", [ret(ident("a"))])), "own-name");
  assert.equal(arrowDemotion(fnE(null, [ret(ident("a"))])), null, "anonymous: no self name");
  assert.equal(arrowDemotion(fnS("a", [ret({ k: "lit", text: "new.target" })])), "own-new-target-or-super");
  assert.equal(arrowDemotion(fnS("a", [ret({ k: "lit", text: "super.x" })])), "own-new-target-or-super");
  assert.equal(arrowDemotion(fnS("a", [ret({ k: "lit", text: "superb" })])), null, "super needs a word boundary");
  assert.equal(arrowDemotion(fnS("a", [{ k: "raw", text: "x" }])), "opaque");
});

test("arrowDemotion: own-frame reads in params, and nested frames are skipped", () => {
  const withParam = (p: Expr): FnStmt => fnS("a", [ONE], { params: [{ k: "default", name: "p", value: p }] as unknown as FnStmt["params"] });
  assert.equal(arrowDemotion(withParam({ k: "this" })), "own-frame-in-params");
  assert.equal(arrowDemotion(withParam({ k: "argumentsObject" })), "own-frame-in-params");
  assert.equal(arrowDemotion(withParam(ident("arguments"))), "own-frame-in-params");
  assert.equal(arrowDemotion(withParam(ident("a"))), "own-frame-in-params");
  assert.equal(arrowDemotion(withParam(ident("b"))), null);
  // a nested non-arrow function owns its `this`; a nested arrow does not.
  assert.equal(arrowDemotion(fnS("a", [ret(fnE(null, [ret({ k: "this" })], { arrow: undefined } as unknown as Partial<FnExpr>))])), null);
  assert.equal(arrowDemotion(fnS("a", [ret(fnE(null, [ret({ k: "this" })]))])), "own-this");
  assert.equal(arrowDemotion(fnS("a", [ret({ k: "class", name: null, superClass: null, members: [{ this: { k: "this" } }] } as unknown as Expr)])), null);
  // `origin` is provenance, never code.
  assert.equal(arrowDemotion(fnS("a", [{ k: "return", arg: { k: "lit", text: "1" }, origin: { k: "this" } } as unknown as Stmt])), null);
});

test("arrowDemotion: result is cached per node", () => {
  const f = fnS("a", [ONE]);
  assert.equal(arrowDemotion(f), null);
  (f.body as Stmt[]).push(ret({ k: "this" }));
  assert.equal(arrowDemotion(f), null);
});

test("arrowListDemotions: leading position, name collisions, own reasons", () => {
  const a = fnS("a", [ONE]);
  assert.equal(arrowListDemotions([a]).size, 0);
  const call: Stmt = { k: "expr", expr: { k: "call", callee: ident("g"), args: [] } as unknown as Expr };
  const b = fnS("b", [ONE]);
  const m = arrowListDemotions([a, call, b]);
  assert.equal(m.get(a), undefined);
  assert.equal(m.get(b), "after-executable-statement");
  // inert statements keep the leading run going
  const c = fnS("c", [ONE]);
  const inertInit: Stmt = { k: "init", kind: "const", name: "x", value: fnE(null, [ONE]) };
  const m2 = arrowListDemotions([{ k: "comment", text: "x" }, { k: "decl", kind: "let", names: ["y"] }, inertInit, c]);
  assert.equal(m2.get(c), undefined);
  // a non-func init is executable
  const d = fnS("d", [ONE]);
  assert.equal(arrowListDemotions([{ k: "init", kind: "const", name: "x", value: ident("z") }, d]).get(d), "after-executable-statement");
  // name collisions: duplicate binding, parameter, nested var, `arguments`
  const e = fnS("e", [ONE]);
  assert.equal(arrowListDemotions([e, { k: "decl", kind: "let", names: ["e"] }]).get(e), "name-collision");
  const e2 = fnS("e", [ONE]);
  assert.equal(arrowListDemotions([e2], ["e"]).get(e2), "name-collision");
  assert.equal(arrowListDemotions([fnS("q", [ONE])], ["e"]).size, 0);
  const e3 = fnS("e", [ONE]);
  const nestedVar: Stmt = { k: "if", test: ident("t"), then: [{ k: "init", kind: "var", name: "e", value: ident("z") }], else: null } as unknown as Stmt;
  assert.equal(arrowListDemotions([e3, nestedVar]).get(e3), "name-collision");
  const e3b = fnS("e", [ONE]);
  const nestedLet: Stmt = { k: "if", test: ident("t"), then: [{ k: "init", kind: "let", name: "e", value: ident("z") }], else: null } as unknown as Stmt;
  assert.equal(arrowListDemotions([e3b, nestedLet]).get(e3b), undefined, "a block let does not collide");
  const e3c = fnS("e", [ONE]);
  const nestedDecl: Stmt = { k: "if", test: ident("t"), then: [{ k: "decl", kind: "var", names: ["e"] }], else: null } as unknown as Stmt;
  assert.equal(arrowListDemotions([e3c, nestedDecl]).get(e3c), "name-collision");
  const e4 = fnS("arguments", [ONE]);
  assert.equal(arrowListDemotions([e4]).get(e4), "name-collision");
  // own reason wins over position
  const t = fnS("t", [ret({ k: "this" })]);
  assert.equal(arrowListDemotions([t]).get(t), "own-this");
});

test("printProgram: arrow statements, expressions, demotion sink", () => {
  const seen: string[] = [];
  const opts = { indent: "  ", onArrowDemoted: (n: string | null, r: string) => void seen.push(`${n}:${r}`) };
  const out = printProgram([fnS("a", [ONE]), fnS("t", [ret({ k: "this" })])], opts);
  assert.match(out, /^const a = \(\) => \{\n {2}return 1;\n\};$/m);
  assert.match(out, /^function t\(\) \{/m);
  assert.deepEqual(seen, ["t:own-this"]);
  // concise body for a single return of an anonymous arrow expression; object results parenthesised
  const e1 = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [fnE(null, [ONE])] } as unknown as Expr }], opts);
  assert.match(e1, /h\(\(\) => 1\)/);
  const e2 = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [fnE(null, [ret({ k: "object", props: [] } as unknown as Expr)])] } as unknown as Expr }], opts);
  assert.match(e2, /h\(\(\) => \(\{\}\)\)/);
  // a named arrow expression outside NamedEvaluation keeps its name via a keyed wrapper
  const e3 = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [fnE("nm", [ONE])] } as unknown as Expr }], opts);
  assert.match(e3, /h\(\{nm: \(\) => \{[\s\S]*\}\}\.nm\)/);
  const e3b = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [fnE("a-b", [ONE])] } as unknown as Expr }], opts);
  assert.match(e3b, /h\(\{"a-b": \(\) => \{[\s\S]*\}\}\["a-b"\]\)/);
  // placeholder names are not keyed
  const e4 = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [fnE("_fn3", [ONE])] } as unknown as Expr }], opts);
  assert.doesNotMatch(e4, /_fn3/);
  // NamedEvaluation positions: `let x = ...` and `x = ...` need no wrapper
  const e5 = printProgram([{ k: "init", kind: "let", name: "nm", value: fnE("nm", [ONE, ONE]) }], opts);
  assert.match(e5, /^let nm = \(\) => \{/m);
  const e6 = printProgram([{ k: "expr", expr: { k: "assign", target: ident("nm"), value: fnE("nm", [ONE, ONE]) } as unknown as Expr }], opts);
  assert.match(e6, /nm = \(\) => \{/);
  assert.doesNotMatch(e6, /\{nm:/);
  // an arrow expression naming itself prints as a function
  seen.length = 0;
  const e7 = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [fnE("rec", [ret(ident("rec"))])] } as unknown as Expr }], opts);
  assert.match(e7, /function rec\(\)/);
  assert.deepEqual(seen, ["rec:own-name"]);
  // a statement-level arrow after an executable statement is demoted and reported
  seen.length = 0;
  printProgram([{ k: "expr", expr: { k: "call", callee: ident("g"), args: [] } as unknown as Expr }, fnS("late", [ONE])], opts);
  assert.deepEqual(seen, ["late:after-executable-statement"]);
});
