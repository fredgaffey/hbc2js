// Pure unit tests for src/emit/arrow-form.ts demotion logic and the printer's
// arrow/function choice (design arrows-as-arrows, mutation check arrows-1214).
// Hand-built ASTs only: no bytecode, no VM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { arrowDemotion, arrowEligible, arrowListDemotions } from "../../../src/emit/arrow-form.ts";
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

test("F1: a function in a default parameter does not hide the outer params from the collision check", () => {
  const inner = fnE(null, [ONE]);
  const outer = fnE("o", [fnS("a", [ONE])], { arrow: undefined, params: [{ k: "ident", name: "a" }, { k: "default", name: "cb", value: inner }] } as unknown as Partial<FnExpr>);
  const out = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [outer] } as unknown as Expr }], { indent: "  " });
  assert.match(out, /function a\(\)/);
  assert.doesNotMatch(out, /const a =/);
});

test("F2: statement-level arrows inside a switch case are demoted", () => {
  const f = fnS("f", [ONE]);
  assert.equal(arrowListDemotions([f], [], true).get(f), "switch-case");
  const out = printProgram([{ k: "switch", disc: ident("k"), cases: [{ test: { k: "lit", text: "0" }, body: [fnS("f", [ONE])] }] } as unknown as Stmt], { indent: "  " });
  assert.match(out, /function f\(\)/);
  assert.doesNotMatch(out, /const f =/);
});

test("F3: a written name, or a for-in/of head, demotes the const form", () => {
  const w = (e: Expr): Stmt => ({ k: "expr", expr: e });
  const cases: [string, Stmt][] = [
    ["assign", w({ k: "assign", target: ident("f"), value: ident("x") })],
    ["destructure", w({ k: "destructure", pattern: { k: "parr", elements: [{ k: "pid", name: "f" }] }, source: ident("x") } as unknown as Expr)],
    ["for-of", { k: "for-of", label: null, decl: null, left: ident("f"), right: ident("xs"), body: [] } as unknown as Stmt],
    ["for-in var", { k: "for-in", label: null, decl: "var", left: ident("f"), right: ident("xs"), body: [] } as unknown as Stmt],
    ["nested fn", w({ k: "call", callee: fnE(null, [w({ k: "assign", target: ident("f"), value: ident("x") })], { arrow: undefined } as unknown as Partial<FnExpr>), args: [] } as unknown as Expr)],
  ];
  for (const [label, st] of cases) {
    const f = fnS("f", [ONE]);
    assert.equal(arrowListDemotions([f, st]).get(f), "name-written", label);
  }
  const g = fnS("f", [ONE]);
  assert.equal(arrowListDemotions([g, { k: "expr", expr: { k: "assign", target: ident("other"), value: ident("f") } } as unknown as Stmt]).get(g), undefined);
  const h = fnS("f", [ONE]);
  const m: Stmt = { k: "expr", expr: { k: "assign", target: { k: "member", obj: ident("f"), prop: { k: "lit", text: "x" }, computed: false }, value: ident("x") } } as unknown as Stmt;
  assert.equal(arrowListDemotions([h, m]).get(h), undefined, "a property write is not a write to the binding");
});

test("F6: __proto__ is never the keyed name", () => {
  const out = printProgram([{ k: "expr", expr: { k: "call", callee: ident("h"), args: [fnE("__proto__", [ONE])] } as unknown as Expr }], { indent: "  " });
  assert.doesNotMatch(out, /\{__proto__:/);
});

test("F2: the switch-case flag does not leak into later bodies", () => {
  const sw = { k: "switch", disc: ident("k"), cases: [{ test: null, body: [] }] } as unknown as Stmt;
  const init: Stmt = { k: "init", kind: "const", name: "x", value: fnE(null, [fnS("g", [ONE])], { arrow: undefined } as unknown as Partial<FnExpr>) };
  assert.match(printProgram([sw, init], { indent: "  " }), /const g = /);
});

// arrowEligible on a hand-built analysis: fn 1 is created by fn 0 (the global).
function elig(opts: { ops?: string[]; flags?: object; extra?: string[]; untrusted?: boolean; decodeFails?: boolean; target?: number } = {}): boolean {
  const ins = (name: string, ...ops: number[]) => ({ name, operands: ops.map((value) => ({ value })) });
  const target = opts.target ?? 1;
  const fns = [
    { index: 0, header: { flags: { prohibitInvoke: "construct", kindKnown: false } }, instructions: [ins(opts.ops?.[0] ?? "CreateClosure", 0, 0, target)] },
    { index: 1, header: { flags: { prohibitInvoke: "construct", kindKnown: false, ...opts.flags } }, instructions: (opts.extra ?? []).map((n) => ins(n)) },
  ];
  const analysis = {
    module: { header: { globalCodeIndex: 0 }, functions: fns, diagnostics: opts.untrusted ? [{ code: "W_UNEXPECTED_INFO_FLAGS", context: { functionIndex: 1 } }] : [] },
    decoded: (i: number) => {
      if (opts.decodeFails && i === 0) throw new Error("x");
      return fns[i]!;
    },
  };
  return arrowEligible(analysis as never, fns[target]! as never);
}

test("arrowEligible: each criterion on a hand-built module", () => {
  assert.equal(elig(), true);
  assert.equal(elig({ flags: { prohibitInvoke: "none" } }), false);
  assert.equal(elig({ flags: { kindKnown: true, kind: "Generator" } }), false);
  assert.equal(elig({ flags: { kindKnown: true, kind: "Normal" } }), true);
  assert.equal(elig({ target: 0, ops: ["CreateClosure"] }), false, "the global function is never an arrow");
  assert.equal(elig({ untrusted: true }), false);
  assert.equal(elig({ decodeFails: true }), false);
  assert.equal(elig({ ops: ["CreateGeneratorClosure"] }), false);
  assert.equal(elig({ ops: ["CreateClosureLongIndex"] }), true);
  assert.equal(elig({ extra: ["LoadThisNS"] }), false);
  assert.equal(elig({ extra: ["ReifyArgumentsLoose"] }), false);
  assert.equal(elig({ extra: ["GetNewTarget"] }), false);
  assert.equal(elig({ extra: ["CreateArguments"] }), false);
  assert.equal(elig({ extra: ["GetArgumentsLength"] }), false);
  assert.equal(elig({ extra: ["Add"] }), true);
  assert.equal(elig({ ops: ["Add"] }), false, "no creation site");
});

// integrate-2 (arrows-1214 x fix1090): fixture 1870 at v84 has
// `var _fn7 = (0, (a1) => {...})` ahead of the arrows f/g. That initialiser
// only creates a closure, so it must not end the leading run (it demoted f/g
// to `function` with after-executable-statement).
test("arrowListDemotions: `var x = (0, function () {})` is inert; other sequences are not", () => {
  const zero = { k: "lit", text: "0" } as unknown as Expr;
  const call = { k: "call", callee: ident("g"), args: [] } as unknown as Expr;
  const seqInit = (exprs: Expr[]): Stmt => ({ k: "init", kind: "var", name: "_fn7", value: { k: "seq", exprs } as unknown as Expr });
  const a = fnS("a", [ONE]);
  assert.equal(arrowListDemotions([seqInit([zero, fnE(null, [ONE])]), a]).get(a), undefined);
  for (const [what, exprs] of [["call first", [call, fnE(null, [ONE])]], ["call second", [zero, call]], ["three elements", [zero, call, fnE(null, [ONE])]]] as [string, Expr[]][]) {
    const b = fnS("b", [ONE]);
    assert.equal(arrowListDemotions([seqInit(exprs), b]).get(b), "after-executable-statement", what);
  }
});
