// ACCEPTANCE: rung `global-var-read` (stage B) -- docs/specs/passes/
// 03-global-access.md section 9 (design single-use-register-inliner section
// 6). Unit cases per condition, the checker rejecting hand-built bad
// rewrites, and end-to-end text on constructs 1830-1832 at v99. Behaviour
// preservation end to end is T2 on constructs 1830-1833.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";
import { foldStmt, holdsGlobal, match, type GlobalVarEnv } from "../../../src/passes/global-var-read/match.ts";
import { rewrite } from "../../../src/passes/global-var-read/rewrite.ts";
import { check } from "../../../src/passes/global-var-read/check.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const id = (name: string, extra: Any = {}): Any => ({ k: "ident", name, ...extra });
const lit = (text: string): Any => ({ k: "lit", text });
const mem = (obj: Any, p: string): Any => ({ k: "member", obj, prop: lit(p), computed: false });
const G = (): Any => id("globalThis");
const ex = (expr: Any): Any => ({ k: "expr", expr });
const asg = (target: Any, value: Any): Any => ex({ k: "assign", target, value });
const init = (name: string, value: Any): Any => ({ k: "init", kind: "let", name, value });
const call = (callee: Any, ...args: Any[]): Any => ({ k: "call", callee, args });
const ret = (arg: Any): Any => ({ k: "return", arg });
const env = (declared: string[] = ["note", "log"], enclosing: string[] = ["C"]): GlobalVarEnv => ({ declared: (n) => declared.includes(n), enclosingNames: new Set(enclosing) });
const ctxOf = (fnBody: Any[], e: GlobalVarEnv = env()): Any => ({ functionIndex: 2, fnBody, module: { globalVarDeclared: e.declared, enclosingFunctionNames: () => e.enclosingNames } });
const folded = (body: Any[], i: number, e = env()): string | null => {
  const r = foldStmt(body, body, i, e);
  return r === null ? null : JSON.stringify(r.stmt);
};

test("global-var-read: holdsGlobal -- local proof, whole-function proof, clobber, closure capture", () => {
  const local = [init("r3", G()), init("r5", mem(id("r3"), "note"))];
  assert.equal(holdsGlobal(local, local, 1, "r3"), true);
  const clobbered = [init("r3", G()), asg(id("r3"), lit("1")), init("r5", mem(id("r3"), "note"))];
  assert.equal(holdsGlobal(clobbered, clobbered, 2, "r3"), false);
  const inner = [init("r5", mem(id("r3"), "note"))];
  const nested = [init("r3", G()), { k: "if", test: id("c"), then: inner, else: [] }];
  assert.equal(holdsGlobal(nested, inner, 0, "r3"), true, "only write is a top-level globalThis store before the containing statement");
  const late = [{ k: "if", test: id("c"), then: inner, else: [] }, init("r3", G())];
  assert.equal(holdsGlobal(late, inner, 0, "r3"), false, "the def runs after the read");
  const twice = [init("r3", G()), { k: "if", test: id("c"), then: [asg(id("r3"), lit("1"))], else: [] }, { k: "if", test: id("d"), then: inner, else: [] }];
  assert.equal(holdsGlobal(twice, inner, 0, "r3"), false);
  const captured = [init("r3", G()), init("r5", mem(id("r3"), "note")), ex({ k: "func", name: null, params: [], body: [asg(id("r3"), lit("1"))] })];
  assert.equal(holdsGlobal(captured, captured, 1, "r3"), true, "a nested frame's r3 is its own register (registers are never captured)");
  const marked = [init("r3", id("globalThis", { global: true })), init("r5", mem(id("r3"), "note"))];
  assert.equal(holdsGlobal(marked, marked, 1, "r3"), false, "a folded `globalThis` property read is not the global object");
});

test("global-var-read: a declared global read folds; undeclared, enclosing-name, shadowed, implicit and marked-globalThis reads do not", () => {
  const body = [init("r3", G()), init("r5", mem(id("r3"), "note"))];
  assert.equal(folded(body, 1), JSON.stringify(init("r5", id("note", { global: true }))));
  assert.equal(folded([init("r5", mem(G(), "note"))], 0), JSON.stringify(init("r5", id("note", { global: true }))));
  assert.equal(folded(body, 1, env(["log"])), null, "not DeclareGlobalVar'd");
  assert.equal(folded(body, 1, env(["note"], ["note"])), null, "the function (or a creator) is named note");
  assert.equal(folded([init("note", lit("1")), init("r5", mem(G(), "note"))], 1), null, "a local note shadows");
  assert.equal(folded([init("r5", mem(G(), "undefined"))], 0, env(["undefined"])), null);
  assert.equal(folded([init("globalThis", lit("1")), init("r5", mem(G(), "note"))], 1), null, "a local globalThis");
  assert.equal(folded([init("r3", G()), init("r5", { k: "seq", exprs: [asg(id("r3"), lit("1")).expr, mem(id("r3"), "note")] })], 1), null, "the statement rewrites rG before its read");
  assert.equal(folded([ex({ k: "class", name: null, superClass: mem(G(), "note"), members: [] })], 0), null, "a class is never entered");
  assert.equal(folded([init("r5", mem(id("globalThis", { global: true }), "note"))], 0), null);
  assert.equal(folded([init("r5", { k: "member", obj: G(), prop: lit("note"), computed: true })], 0), null);
});

test("global-var-read: write, delete, method-callee and incdec sites keep their form; a (0, G.p) callee becomes bare", () => {
  assert.equal(folded([asg(mem(G(), "note"), lit("1"))], 0), null);
  assert.equal(folded([ex({ k: "unary", op: "delete ", arg: mem(G(), "note") })], 0), null);
  assert.equal(folded([ex(call(mem(G(), "note"), lit("1")))], 0), null, "G.p() passes this = the global object");
  assert.equal(folded([ex({ k: "cond", test: mem(G(), "note"), then: lit("1"), else: lit("2"), incdec: "++" })], 0), null);
  assert.equal(folded([ex({ k: "tagged", tag: mem(G(), "note"), quasi: { k: "template", quasis: [""], exprs: [] } })], 0), null);
  const seq = { k: "seq", exprs: [lit("0"), mem(G(), "note")] };
  assert.equal(folded([ex(call(seq, lit("1")))], 0), JSON.stringify(ex(call(id("note", { global: true }), lit("1")))));
  assert.equal(folded([asg(mem(mem(G(), "log"), "x"), mem(G(), "note"))], 0), JSON.stringify(asg(mem(id("log", { global: true }), "x"), id("note", { global: true }))));
  assert.equal(folded([ex({ k: "new", callee: mem(G(), "note"), args: [] })], 0), JSON.stringify(ex({ k: "new", callee: id("note", { global: true }), args: [] })));
  assert.equal(folded([ret(null)], 0), null);
  assert.equal(folded([ex({ k: "func", name: null, params: [], body: [ret(mem(G(), "note"))] })], 0), null, "a nested frame is its own site");
});

test("global-var-read: match/rewrite/check round trip; the checker rejects an undeclared fold and a two-statement edit", () => {
  const body = [init("r3", G()), init("r5", mem(id("r3"), "note")), { k: "throw", arg: mem(id("r3"), "log") }, { k: "if", test: mem(id("r3"), "log"), then: [], else: [] }];
  const ctx = ctxOf(body);
  const m = match(body, ctx)!;
  assert.equal(m.data.index, 1);
  const after = rewrite(m, ctx);
  assert.deepEqual(check(body, after, ctx), { ok: true });
  const bad = body.map((s, k) => (k === 1 ? init("r5", id("note", { global: true })) : s));
  assert.equal(check(body, bad, ctxOf(body, env(["log"]))).ok, false);
  const two: Any[] = after.map((s, k): Any => (k === 2 ? { k: "throw", arg: id("log", { global: true }) } : s));
  assert.equal(check(body, two, ctx).ok, false);
  assert.equal(match(body, { functionIndex: 2, fnBody: body } as Any), null, "no module view: no site");
  const unmarked = body.map((s, k) => (k === 1 ? init("r5", id("note")) : s));
  assert.equal(check(body, unmarked, ctx).ok, false, "re-derivation stamps global: true");
  const body2 = [init("r3", G()), init("r5", mem(id("r3"), "note")), { k: "throw", arg: mem(id("r3"), "note") }];
  const both = body2.map((s, k) => (k === 1 ? init("r5", id("note", { global: true })) : k === 2 ? { k: "throw", arg: id("note", { global: true }) } : s));
  assert.equal(check(body2, both, ctxOf(body2)).ok, false, "one statement per site");
});

const js = (fixture: string): string => decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, "v99.hbc"))), { resolveV98Ambiguity: true, passes: {} }).code;

test("global-var-read: constructs 1830-1832 at v99", () => {
  // gvr-fix-1221: `note` is a global function fn-naming declares (`function
  // note(`), so its reads keep `globalThis.note`; the plain vars still fold.
  const f = js("1830-global-var-read-fold");
  assert.match(f, /function note\(/);
  assert.match(f, /\(0, r\d+\.note\)\("a", a1\)/);
  assert.match(f, /[^.\w]log\.push\(a1\)/);
  assert.match(f, /typeof count\)/);
  const n = js("1831-global-var-read-name-collision");
  assert.match(n, /\(0, globalThis\.note\)\("o"\)/, "fn named note keeps the global-object read");
  assert.doesNotMatch(n, /[^.]\bnote\("i"\)/, "a function created inside fn note keeps it too");
  assert.match(n, /return note\("n"\);/, "note3's creator outer is not named note");
  const c = js("1832-global-var-read-globalthis-reassigned");
  assert.match(c, /globalThis\.note\("e"\)/);
  assert.match(c, /\(0, globalThis\.note\)\("f"\)/);
  assert.match(c, /return note\("b"\);/);
});

test("global-var-read A2: no fold in a function whose own frame contains a direct eval", () => {
  const body = [ex(call(id("eval"), id("r1"))), ret(mem(G(), "note"))];
  assert.equal(folded(body, 1), null);
  assert.equal(match(body, ctxOf(body)), null);
  const nested = [ex({ k: "func", name: null, params: [], body: [ex(call(id("eval"), id("r1")))] }), ret(mem(G(), "note"))];
  assert.notEqual(folded(nested, 1), null, "an eval inside a nested function scopes to that function");
});

// gvr-fix-1221: a function created by this function or by any function that
// encloses it is a binding `fn-naming` may print (`function plain(...)`) in
// a scope the read sits in. Folding `globalThis.plain` to a bare `plain`
// there made fn-naming refuse the declaration (captures-free-name) and fall
// back to `var _fn2 = {plain: function ...}.plain`; the read must keep its
// `globalThis.plain` form instead, while unrelated declared globals still fold.
for (const v of [84, 94, 96, 98, 99]) {
  test(`global-var-read: 610 v${v} leaves fn-naming's global function declarations intact`, () => {
    const code = decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "610-try-tail-overreach", `v${v}.hbc`))), { resolveV98Ambiguity: true }).code;
    assert.match(code, /function plain\(/);
    assert.match(code, /function guarded\(/);
    assert.doesNotMatch(code, /\{plain: function/);
    assert.doesNotMatch(code, /\bplain\(function/, "no bare `plain` read was folded");
    assert.match(code, /[^.\w]reports\.join\(\)/, "the declared global `reports` still folds");
  });
}
