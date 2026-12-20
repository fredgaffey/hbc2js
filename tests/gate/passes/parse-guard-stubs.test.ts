// P-1 F3 (burn-1213 design p1-f3-guard-stubs): the stage-B parse guard
// (`parses`, src/passes/ast.ts) replaces a nested function body whose verdict
// it already holds, under the exact verdict context (params identity,
// inherited strictness, generator/async, func/iife), by that body's directive
// prologue (src/passes/parse-stub.ts). These cases pin the saving and every
// context field of the key: each "(N)" case is red against a naive "stub by
// body identity only" guard. Every case builds fresh top-level lists, because
// `parses` itself is memoised by list identity.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import type { Expr, Param, Stmt } from "../../../src/emit/ast.ts";
import { parses, _parseBytesForTests } from "../../../src/passes/ast.ts";
import { prologueStrict, _okBodiesHasForTests } from "../../../src/passes/parse-stub.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const call = (name: string, ...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id(name), args } });
const ps = (...names: string[]): Param[] => names.map((name) => ({ name }));
type FnOpts = { name?: string | null; generator?: true; async?: true };
const fnExpr = (params: readonly Param[], body: readonly Stmt[], o: FnOpts = {}): Expr => ({ k: "func", name: o.name ?? null, params, body, ...(o.generator ? { generator: true as const } : {}), ...(o.async ? { async: true as const } : {}) });
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id("x"), value: e } as Expr });
const useStrict: Stmt = { k: "directive", text: "use strict" };

function withEnv<T>(name: string, value: string | undefined, f: () => T): T {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return f();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

test("F3 t-counted: an outer-only change re-parses only the spine, not 200 verified inline bodies", () => {
  const big = (i: number): readonly Stmt[] => Array.from({ length: 30 }, (_, j) => ({ k: "init", kind: "const", name: `v${i}_${j}`, value: { k: "bin", op: "+", left: id(`a${j}`), right: lit(String(j)) } as Expr }) as Stmt);
  const funcs: Stmt[] = Array.from({ length: 200 }, (_, i) => exprStmt(fnExpr(ps("a0", "a1"), big(i))));
  let list: readonly Stmt[] = [call("head"), ...funcs, call("tail")];
  const b0 = _parseBytesForTests().bytes;
  assert.equal(parses(list), true);
  const first = _parseBytesForTests().bytes - b0;
  for (let k = 0; k < 3; k++) {
    const next = list.slice();
    next[k === 1 ? next.length - 1 : 0] = call(`changed${k}`);
    list = next;
    assert.equal(parses(list), true);
  }
  const total = _parseBytesForTests().bytes - b0;
  assert.ok(total <= 1.2 * first, `parse bytes ${total} > 1.2 x first call ${first}`);
});

test("F3 t-counted: HBC2JS_PARSE_STUBS=0 turns stubbing off", () => {
  withEnv("HBC2JS_PARSE_STUBS", "0", () => {
    const body: readonly Stmt[] = Array.from({ length: 50 }, (_, j) => call(`f${j}`));
    const a: readonly Stmt[] = [exprStmt(fnExpr([], body))];
    assert.equal(parses(a), true);
    const b0 = _parseBytesForTests().bytes;
    assert.equal(parses([call("other"), ...a]), true);
    assert.ok(_parseBytesForTests().bytes - b0 > 50 * 5, "the off switch must print the full body");
  });
});

test("F3 t-break-label: a failing parse records nothing", () => {
  const body: readonly Stmt[] = [{ k: "break", label: "L" }];
  const f = exprStmt(fnExpr([], body));
  assert.equal(parses([f]), false);
  assert.equal(parses([call("g"), f]), false);
  assert.equal(_okBodiesHasForTests(body), false);
});

test("F3 t-params (N): a body verified under (b) is not reused under (a)", () => {
  const body: readonly Stmt[] = [{ k: "decl", kind: "let", names: ["a"] }];
  assert.equal(parses([exprStmt(fnExpr(ps("b"), body))]), true);
  assert.equal(parses([call("g"), exprStmt(fnExpr(ps("a"), body))]), false);
});

test("F3 t-strict-inherit (N): a sloppy-verified body is not reused in a strict context", () => {
  const body: readonly Stmt[] = [{ k: "init", kind: "var", name: "yield", value: lit("010") }];
  const params = ps("p");
  const f = exprStmt(fnExpr(params, body));
  assert.equal(parses([f]), true);
  assert.equal(parses([useStrict, f]), false, "strict wrapper prologue");
  assert.equal(parses([{ k: "comment", text: "fn#1" }, useStrict, f]), false, "strict prologue after a comment");
  assert.equal(parses([exprStmt(fnExpr([], [useStrict, f]))]), false, "strict enclosing function");
  assert.equal(parses([{ k: "expr", expr: lit('"use strict"') }, f]), false, "string-lit expression directive");
});

test("F3 t-strict-own (N): the kept prologue re-checks the header retroactively", () => {
  const body: readonly Stmt[] = [useStrict, { k: "return", arg: id("a") }];
  const params = ps("a", "b");
  assert.equal(parses([{ k: "func", name: "f", params, body }]), true);
  assert.equal(parses([call("g"), { k: "func", name: "eval", params, body }]), false);
  assert.equal(parses([call("h"), { k: "func", name: "f", params: ps("a", "a"), body }]), false);
  assert.equal(parses([call("i"), exprStmt(fnExpr(params, body, { name: "arguments" }))]), false);
});

test("F3 t-generator (N): `var yield` verified in a plain function fails in a generator", () => {
  const body: readonly Stmt[] = [{ k: "decl", kind: "var", names: ["yield"] }];
  const params = ps("p");
  assert.equal(parses([exprStmt(fnExpr(params, body))]), true);
  assert.equal(parses([call("g"), exprStmt(fnExpr(params, body, { generator: true }))]), false);
  assert.equal(parses([call("h"), { k: "func", name: "f", params, body, generator: true }]), false);
});

test("F3 t-async (N): `var await` verified in a plain function fails in an async function", () => {
  const body: readonly Stmt[] = [{ k: "decl", kind: "var", names: ["await"] }];
  const params = ps("p");
  assert.equal(parses([exprStmt(fnExpr(params, body))]), true);
  assert.equal(parses([call("g"), exprStmt(fnExpr(params, body, { async: true }))]), false);
});

test("F3 t-class-private (N): nothing verified under a class is reused outside it", () => {
  const body: readonly Stmt[] = [{ k: "return", arg: { k: "member", obj: { k: "this" }, prop: lit("#x"), computed: false } }];
  const inner = fnExpr([], body);
  const cls: Expr = {
    k: "class",
    name: "C",
    superClass: null,
    members: [
      { kind: "field", static: false, computed: false, key: id("#x"), value: null },
      { kind: "method", static: false, computed: false, key: id("m"), value: fnExpr([], [{ k: "return", arg: inner }]) },
    ],
  };
  assert.equal(parses([{ k: "classdecl", name: "C", value: cls }]), true);
  assert.equal(_okBodiesHasForTests(body), false);
  assert.equal(parses([call("g"), exprStmt(inner)]), false);
});

test("F3 t-method (N): a method body using super is not reused as a plain function", () => {
  const body: readonly Stmt[] = [{ k: "expr", expr: { k: "call", callee: { k: "member", obj: id("super"), prop: lit("m"), computed: false }, args: [] } }];
  const method = fnExpr([], body);
  const cls: Expr = { k: "class", name: "C", superClass: null, members: [{ kind: "method", static: false, computed: false, key: id("m"), value: method }] };
  assert.equal(parses([{ k: "classdecl", name: "C", value: cls }]), true);
  assert.equal(parses([call("g"), exprStmt(method)]), false);
});

test("F3 t-raw: a body holding a raw statement is never recorded; a plain one is", () => {
  const rawBody: readonly Stmt[] = [{ k: "raw", text: "y = 1;" }];
  const plainBody: readonly Stmt[] = [call("q")];
  assert.equal(parses([exprStmt(fnExpr([], rawBody)), exprStmt(fnExpr([], plainBody))]), true);
  assert.equal(_okBodiesHasForTests(rawBody), false);
  const plain2: readonly Stmt[] = [call("q2")];
  assert.equal(parses([exprStmt(fnExpr([], plain2))]), true);
  assert.equal(_okBodiesHasForTests(plain2), true);
});

test("F3 t-strict-shape: prologueStrict agrees with vm.Script on both printed directive shapes", () => {
  const sloppyOnly: Stmt = { k: "decl", kind: "var", names: ["yield"] };
  const vmStrict = (src: string): boolean => {
    try {
      new vm.Script(`function f() {\n${src}\nvar yield;\n}`);
      return false;
    } catch {
      return true;
    }
  };
  const cases: Array<[readonly Stmt[], string]> = [
    [[{ k: "directive", text: "use strict" }, sloppyOnly], `"use strict";`],
    [[{ k: "expr", expr: lit('"use strict"') }, sloppyOnly], `"use strict";`],
    [[{ k: "expr", expr: lit("'use strict'") }, sloppyOnly], `'use strict';`],
    [[{ k: "comment", text: "fn#3" }, { k: "directive", text: "use strict" }, sloppyOnly], `// fn#3\n"use strict";`],
    [[{ k: "expr", expr: lit('"a"') }, { k: "directive", text: "use strict" }, sloppyOnly], `"a";\n"use strict";`],
    [[{ k: "expr", expr: lit('"use\\x20strict"') }, sloppyOnly], `"use\\x20strict";`],
    [[call("g"), { k: "directive", text: "use strict" }, sloppyOnly], `g();\n"use strict";`],
    [[{ k: "directive", text: "use asm" }, sloppyOnly], `"use asm";`],
  ];
  for (const [body, src] of cases) {
    assert.equal(prologueStrict(body), vmStrict(src), src);
    // and the guard itself agrees, on fresh lists
    assert.equal(parses([exprStmt(fnExpr([], body.slice()))]), !vmStrict(src), src);
  }
});

test("F3 t-shadow: HBC2JS_PARSE_STUB_SHADOW=1 cross-checks every stubbed verdict without a throw", () => {
  withEnv("HBC2JS_PARSE_STUB_SHADOW", "1", () => {
    const ok: readonly Stmt[] = [call("a"), { k: "return", arg: null }];
    const bad: readonly Stmt[] = [{ k: "decl", kind: "let", names: ["p"] }];
    const params = ps("q");
    const f = exprStmt(fnExpr(params, ok));
    const g = { k: "func", name: "g", params, body: bad } as Stmt;
    assert.equal(parses([f, g]), true);
    assert.equal(_okBodiesHasForTests(ok), true);
    assert.equal(parses([call("z"), f, g]), true);
    assert.equal(parses([useStrict, f, g]), true);
    assert.equal(parses([call("y"), f, { k: "func", name: "g", params: ps("p"), body: bad }]), false);
    assert.equal(parses([call("w"), { k: "break", label: "L" }, f]), false);
  });
});

// --- review-p1f3 follow-ups (F1/F3/F4/F5) ---

const tmpl = (...quasis: string[]): Expr => ({ k: "template", quasis, exprs: quasis.slice(1).map((_, i) => id(`t${i}`)) });
const fullVerdict = (stmts: readonly Stmt[]): boolean => withEnv("HBC2JS_PARSE_STUBS", "0", () => parses(stmts.slice()));

test("F3 review F1: a malformed template quasi cannot pair a backtick across a stubbed body", () => {
  // Reviewer's worked example: call 1 records F's body; call 2 prints
  // [S, F, C] with S = y = <template quasis ["`"]> and C a comment "`;".
  // Stubbed, the template opened in S closes at C's backtick and the text
  // parses; in full it closes at the first backtick of F's body and fails.
  const f: Stmt = { k: "func", name: "f", params: [], body: [{ k: "expr", expr: { k: "assign", target: id("x"), value: tmpl("a") } as Expr }] };
  assert.equal(parses([f]), true);
  const s: Stmt = { k: "expr", expr: { k: "assign", target: id("y"), value: tmpl("`") } as Expr };
  const c: Stmt = { k: "comment", text: "`;" };
  const full = fullVerdict([s, f, c]);
  assert.equal(full, false, "the full text must not parse");
  assert.equal(parses([s, f, c]), full, "stubbed and full verdicts must agree");
});

test("F3 review F1: unsafe quasi, string literal and regex texts disable stubbing", async () => {
  const { _stubSubstitutionsForTests } = await import("../../../src/passes/parse-stub.ts");
  const body: readonly Stmt[] = [call("inner")];
  const f = exprStmt(fnExpr([], body));
  assert.equal(parses([f]), true);
  const n0 = _stubSubstitutionsForTests();
  assert.equal(parses([call("ok1"), f]), true);
  assert.ok(_stubSubstitutionsForTests() > n0, "a plain tree is stubbed");
  const unsafe: Expr[] = [tmpl("${"), tmpl("a\\\\`"), lit('"a\nb"'), lit("'unterminated"), { k: "regex", pattern: "a b", flags: "" }];
  for (const e of unsafe) {
    const n = _stubSubstitutionsForTests();
    parses([{ k: "expr", expr: e }, f]);
    assert.equal(_stubSubstitutionsForTests(), n, `no stub next to ${JSON.stringify(e)}`);
  }
  const n1 = _stubSubstitutionsForTests();
  assert.equal(parses([{ k: "expr", expr: tmpl("a\\`b\\${c") }, f]), true);
  assert.ok(_stubSubstitutionsForTests() > n1, "escaped backtick and ${ are safe");
});

test("F3 review F3: a statement holding a stubbed function expression keeps its identity across calls", async () => {
  const { _plainLineMissesForTests } = await import("../../../src/emit/print.ts");
  const body: readonly Stmt[] = Array.from({ length: 20 }, (_, j) => call(`g${j}`));
  const f = exprStmt(fnExpr(ps("a"), body));
  const tail = call("tail");
  assert.equal(parses([call("h0"), f, tail]), true); // records f's body
  assert.equal(parses([call("h1"), f, tail]), true); // first reduction of f
  // Shadow mode off: its full-text print is a second wrapper miss.
  const misses = withEnv("HBC2JS_PARSE_STUB_SHADOW", undefined, () => {
    const m0 = _plainLineMissesForTests();
    assert.equal(parses([call("h2"), f, tail]), true);
    return _plainLineMissesForTests() - m0;
  });
  // The wrapper (fresh per call) and the changed head only: f's reduced
  // statement and tail are memo hits.
  assert.equal(misses, 2);
});

test("F3 review F4: HBC2JS_PARSE_STUBS=0 records nothing either", () => {
  const body: readonly Stmt[] = [call("off")];
  withEnv("HBC2JS_PARSE_STUBS", "0", () => assert.equal(parses([exprStmt(fnExpr([], body))]), true));
  assert.equal(_okBodiesHasForTests(body), false);
});

test("F3 review F5: the stub description names the stubbed functions", async () => {
  const { stubKnown, describeLastStubs } = await import("../../../src/passes/parse-stub.ts");
  const body: readonly Stmt[] = [call("named")];
  const f = exprStmt(fnExpr([], body, { name: "namedFn" }));
  const g: Stmt = { k: "func", name: "declFn", params: [], body };
  assert.equal(parses([f, g]), true);
  assert.notEqual(stubKnown([call("x"), f, g]), undefined);
  const d = describeLastStubs();
  assert.match(d, /2 stub/);
  assert.match(d, /namedFn/);
  assert.match(d, /declFn/);
});
