// ACCEPTANCE: rung `single-use-inline` (stage B) -- design
// single-use-register-inliner sections 3-4 (spec 24 section 14). Unit cases
// per condition on `classifySite` (P2-P5, N1-N15 where reachable in a
// constructor body), the rewrite shapes (decl / merge / drop), and the
// checker rejecting hand-built bad rewrites. End to end: single-use-inline-e2e.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applySite, classifySite, foldAll, foldBody, inertValue, isLocal } from "../../../src/passes/single-use-inline/match.ts";
import { check, checkBody, methodCalls } from "../../../src/passes/single-use-inline/check.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const id = (name: string, extra: Any = {}): Any => ({ k: "ident", name, ...extra });
const g = (name: string): Any => id(name, { global: true });
const lit = (text: string): Any => ({ k: "lit", text });
const mem = (obj: Any, p: string): Any => ({ k: "member", obj, prop: lit(p), computed: false });
const ex = (expr: Any): Any => ({ k: "expr", expr });
const asg = (target: Any, value: Any): Any => ex({ k: "assign", target, value });
const set = (name: string, value: Any): Any => asg(id(name), value);
const init = (name: string, value: Any, kind = "let"): Any => ({ k: "init", kind, name, value });
const decl = (...names: string[]): Any => ({ k: "decl", kind: "let", names });
const call = (callee: Any, ...args: Any[]): Any => ({ k: "call", callee, args });
const ret = (arg: Any): Any => ({ k: "return", arg });
const thisSet = (p: string, v: Any): Any => asg(mem({ k: "this" }, p), v);
const code = (body: Any[], i: number): string | null => {
  const r = classifySite(body, body, i);
  return r === null ? null : "code" in r ? r.code : "site";
};
const text = (l: readonly Any[]): string => JSON.stringify(l);

test("single-use-inline P1/P2: a register callee read once becomes the value; a member value is wrapped (0, o.m)", () => {
  const body = [init("r5", g("note")), init("r1", id("undefined")), thisSet("first", call(id("r5"), lit('"first"'), lit("1"))), set("r5", g("log")), set("r3", call(mem(id("r5"), "push"), lit('"c"'))), decl("r3")];
  assert.equal(code(body, 0), "site", "P4: crosses the inert `let r1 = undefined`");
  const once = applySite(body, classifySite(body, body, 0) as Any);
  assert.equal(text(once.slice(0, 3)), text([decl("r5"), init("r1", id("undefined")), thisSet("first", call(g("note"), lit('"first"'), lit("1")))]), "the def becomes `let r5;` (r5 is written again later)");
  const done = foldBody(body);
  assert.equal(text(done), text([init("r1", id("undefined")), thisSet("first", call(g("note"), lit('"first"'), lit("1"))), set("r3", call(mem(g("log"), "push"), lit('"c"'))), decl("r3")]), "the later store folds too and `let r5;` goes");
  const m = [init("r5", mem(g("o"), "m")), ret(call(id("r5"), lit("1")))];
  assert.equal(text(foldBody(m)), text([ret(call({ k: "seq", exprs: [lit("0"), mem(g("o"), "m")] }, lit("1")))]), "P2: never `o.m(1)`, which binds this");
  const tagged = [init("r5", mem(g("o"), "m")), ret({ k: "tagged", tag: id("r5"), quasi: { k: "template", quasis: [""], exprs: [] } })];
  assert.equal(code(tagged, 0), "impure-move", "a tagged template is an effect to firstReadOrder: refused, never rewritten");
});

test("single-use-inline P3/P5: one getter read; the overwrite chain merges into one declaration", () => {
  const p3 = [init("r1", mem(id("r0"), "g")), ex(call(g("log"), id("r1"))), decl("r0")];
  assert.equal(code(p3, 0), "impure-move", "a global callee is evaluated before the argument");
  const p3b = [decl("r0"), init("r1", mem(id("r0"), "g")), ex(call(id("r0"), id("r1")))];
  assert.equal(code(p3b, 1), "site", "a local callee read is unobservable");
  const chain = [init("r2", mem(g("ns"), "X")), set("r2", { k: "new", callee: id("r2"), args: [] }), thisSet("e", id("r2"))];
  assert.equal(code(chain, 0), "site");
  const merged = applySite(chain, classifySite(chain, chain, 0) as Any);
  assert.equal(text(merged), text([init("r2", { k: "new", callee: mem(g("ns"), "X"), args: [] }), thisSet("e", id("r2"))]));
  assert.equal(text(foldBody(chain)), text([thisSet("e", { k: "new", callee: mem(g("ns"), "X"), args: [] })]));
  const named = [decl("X", "x"), set("X", mem(g("ns"), "X")), set("x", { k: "new", callee: id("X"), args: [] }), thisSet("e", id("x"))];
  assert.equal(text(foldBody(named)), text([thisSet("e", { k: "new", callee: mem(g("ns"), "X"), args: [] })]), "renamed uncaptured locals behave as registers; the empty decl goes");
  const newCall = [init("r2", call(g("f"))), ret({ k: "new", callee: id("r2"), args: [] })];
  assert.equal(code(newCall, 0), "callee-form");
});

test("single-use-inline N1-N6: two reads, impure crossings, conditional use, loop use, effect before the read", () => {
  assert.equal(code([init("r1", g("v")), ret({ k: "bin", op: "+", left: id("r1"), right: id("r1") })], 0), "two-reads");
  assert.equal(code([init("r1", mem(g("o"), "g")), ex(call(g("side"))), ret(id("r1"))], 0), "impure-cross");
  const env = [init("r1", mem(g("o"), "g")), set("r2", id("_e0_1", { env: true })), ret(id("r1")), decl("r2")];
  assert.equal(code(env, 0), "impure-cross", "N3: the crossed store reads an env slot a getter may write");
  assert.equal(code([init("r1", mem(g("o"), "g")), set("r2", g("x")), ret(id("r1")), decl("r2")], 0), "impure-cross", "a global read is not commutable");
  assert.equal(code([init("r1", mem(g("o"), "g")), set("r2", { k: "this" }), ret(id("r1")), decl("r2")], 0), "impure-cross", "`this` is not commutable (TDZ before super)");
  assert.equal(code([init("r1", mem(g("o"), "g")), set("r2", id("r9")), ret(id("r1")), decl("r2"), decl("r9")], 0), "impure-cross", "a register read in its TDZ can throw");
  assert.equal(code([decl("r9"), init("r1", mem(g("o"), "g")), set("r2", id("r9")), ret(id("r1")), decl("r2")], 1), "site", "a declared register read commutes");
  assert.equal(code([decl("c"), init("r1", mem(g("o"), "g")), ret({ k: "logical", op: "&&", left: id("c"), right: id("r1") })], 1), "impure-move");
  assert.equal(code([decl("c"), init("r1", mem(g("o"), "g")), ret({ k: "cond", test: id("c"), then: id("r1"), else: lit("1") })], 1), "impure-move");
  assert.equal(code([init("r1", mem(g("o"), "g")), ret({ k: "optmember", obj: g("p"), prop: id("r1"), computed: true })], 0), "impure-move");
  assert.equal(code([init("r1", mem(g("o"), "g")), { k: "while", test: id("r1"), body: [] }], 0), "use-under-control-flow");
  assert.equal(code([init("r1", mem(g("o"), "g")), { k: "if", test: g("c"), then: [ret(id("r1"))], else: [] }], 0), "use-under-control-flow");
  assert.equal(code([init("r1", mem(g("o"), "g")), ret(call(g("g"), call(g("h")), id("r1")))], 0), "impure-move", "N6");
  assert.equal(code([init("r1", mem(g("o"), "g")), ret({ k: "await", arg: id("r1") })], 0), "impure-move", "N10: unknown nodes are effects");
});

test("single-use-inline N7/N8/N13: throw-live register, crossed throw-live store, exception-only liveness never suffices", () => {
  const n7inner: Any[] = [init("r1", mem(g("o"), "g")), ex(call(id("r1")))];
  const n7 = [decl("r1"), set("r1", lit("0")), { k: "try", block: n7inner, param: "e", handler: [ret(id("r1"))] }];
  const r7 = classifySite(n7, n7inner, 0);
  assert.ok(r7 !== null && "code" in r7 && (r7.code === "throw-live" || r7.code === "live-after"), `N7: ${JSON.stringify(r7)}`);
  const n8inner: Any[] = [set("r1", mem(g("o"), "g")), set("r2", lit("1")), ex(call(id("r1")))];
  const n8 = [decl("r1", "r2"), set("r2", lit("0")), { k: "try", block: n8inner, param: "e", handler: [ret(id("r2"))] }];
  const r8 = classifySite(n8, n8inner, 0);
  assert.ok(r8 !== null && "code" in r8 && r8.code === "crossed-throw-live", `N8: ${JSON.stringify(r8)}`);
  const n13 = [decl("c", "f"), init("r1", mem(g("o"), "g")), ex(call(id("f"), id("r1"))), { k: "if", test: id("c"), then: [ex(call(g("print"), id("r1")))], else: [] }];
  assert.equal(code(n13, 1), "live-after", "N13: regThrowLive is false here, but r1 is live on the normal path");
});

test("single-use-inline N9/N12/N14 and the rest: typeof/delete, capture, Reflect.apply consumer, const, self-read, definitions", () => {
  assert.equal(code([init("r1", g("u")), ret({ k: "unary", op: "typeof ", arg: id("r1") })], 0), "typeof-delete");
  assert.equal(code([init("r1", g("u")), ret({ k: "unary", op: "delete ", arg: id("r1") })], 0), "typeof-delete");
  const captured = [init("x", g("u")), ret(id("x")), ex({ k: "func", name: null, params: [], body: [ret(id("x"))] })];
  assert.equal(code(captured, 0), null, "N12: a captured (named) local is no local");
  assert.equal(isLocal(captured, "x"), false);
  assert.equal(isLocal([init("r1", g("u")), ex({ k: "func", name: null, params: [], body: [ret(id("r1"))] })], "r1"), true, "a nested frame's r1 is its own register");
  assert.equal(isLocal([ret(id("r1"))], "r1"), false, "undeclared");
  const refl = call(mem(id("Reflect"), "apply"), id("r1"), g("o"), { k: "array", elements: [] });
  assert.equal(code([init("r1", mem(g("o"), "m")), ret(refl)], 0), "method-read-site", "N14");
  assert.equal(code([init("r1", mem(g("o"), "m")), ret({ ...call(id("r1")), methodRead: true })], 0), "method-read-site");
  assert.equal(code([init("r1", g("u"), "const"), ret(id("r1")), ret(id("r1"))], 0), "const", "a const read again later");
  assert.equal(code([decl("r1"), set("r1", mem(id("r1"), "next")), ret(id("r1"))], 1), "self-read");
  assert.equal(code([init("r1", { k: "func", name: null, params: [], body: [] }), thisSet("f", id("r1"))], 0), "definition");
  assert.equal(code([init("r1", g("u")), set("r1", lit("2"))], 0), "two-reads", "the next mention is a write, not a read");
  assert.equal(code([init("r1", g("u"))], 0), null, "nothing reads it");
  assert.equal(code([decl("r2"), init("r1", mem(id("r2"), "p")), ret({ k: "seq", exprs: [{ k: "assign", target: id("r2"), value: lit("1") }, id("r1")] })], 1), "write-at-use", "the use rewrites what E reads before the read");
  assert.equal(code([decl("r2"), init("r1", id("r2")), set("r2", lit("1")), ret(id("r1"))], 1), "impure-cross", "a pure E: a crossed store writes what it reads");
  assert.equal(code([decl("r2"), init("r1", id("r2")), set("r3", lit("1")), ret(id("r1")), decl("r3")], 1), "site", "a pure E crosses an unrelated pure store");
});

test("single-use-inline: inertValue -- literals, undefined, declared locals only", () => {
  const l = [decl("r2"), ex(lit("0"))];
  assert.equal(inertValue(lit("1"), l, l, 1), true);
  assert.equal(inertValue(id("undefined"), l, l, 1), true);
  assert.equal(inertValue(id("r2"), l, l, 1), true);
  assert.equal(inertValue(id("r2"), l, l, 0), false, "read before its declaration");
  assert.equal(inertValue(lit("`a${b}`"), l, l, 1), false);
  assert.equal(inertValue(g("undefined"), l, l, 1), false);
  assert.equal(inertValue(mem(id("r2"), "p"), l, l, 1), false);
});

const cls = (body: Any[]): Any => ({ k: "class", name: "C", superClass: null, members: [{ kind: "method", static: false, computed: false, key: id("constructor"), value: { k: "func", name: null, params: [], body } }] });
const ctor = (c: Any): Any[] => c.members[0].value.body;

test("single-use-inline: foldAll/check round trip; the checker rejects a method-form callee, a crossed getter and a throw-live drop", () => {
  const body = [init("r5", mem(g("o"), "m")), init("r1", id("undefined")), thisSet("first", call(id("r5"), lit("1")))];
  const before = [ex(cls(body))];
  const r = foldAll(before);
  assert.deepEqual(r.folded, ["C"]);
  assert.equal(check(before, r.after, {} as Any).ok, true);
  const methodForm = [init("r1", id("undefined")), thisSet("first", call(mem(g("o"), "m"), lit("1")))];
  assert.equal(methodCalls(methodForm), 1);
  assert.match(checkBody(body, methodForm) ?? "", /method call/);
  assert.equal(check(before, [ex(cls(methodForm))], {} as Any).ok, false);
  const getterBody = [init("r5", mem(g("o"), "g")), ex(call(g("side"))), thisSet("first", id("r5"))];
  const moved = [ex(call(g("side"))), thisSet("first", mem(g("o"), "g"))];
  assert.match(checkBody(getterBody, moved) ?? "", /effect sequence/);
  const inner: Any[] = [set("r1", mem(g("o"), "g")), ex(call(id("r1")))];
  const tb = [decl("r1"), set("r1", lit("0")), { k: "try", block: inner, param: "e", handler: [ret(id("r1"))] }];
  const ta = [decl("r1"), set("r1", lit("0")), { k: "try", block: [ex(call({ k: "seq", exprs: [lit("0"), mem(g("o"), "g")] }))], param: "e", handler: [ret(id("r1"))] }];
  assert.match(checkBody(tb, ta) ?? "", /nested statement list/);
  assert.equal(check(before, before, {} as Any).ok, false, "nothing to re-derive");
  assert.equal(text(ctor((r.after[0] as Any).expr)), text([init("r1", id("undefined")), thisSet("first", call({ k: "seq", exprs: [lit("0"), mem(g("o"), "m")] }, lit("1")))]));
});

test("single-use-inline: a named (var-named) local read again later is never folded -- the liveness module tracks registers only (constructs 810/871 v98)", () => {
  const body = [decl("f"), init("create", call(mem(g("Object"), "create"), id("f"))), asg(mem(id("create"), "parts"), lit("1")), ret(id("create"))];
  assert.equal(code(body, 1), "live-after");
  const written = [decl("x"), set("x", g("u")), ret(id("x")), set("x", lit("2"))];
  assert.equal(code(written, 1), "live-after", "a later write of a named local also refuses (no liveness proof)");
  const once = [decl("x"), set("x", g("u")), ret(id("x"))];
  assert.equal(code(once, 1), "site");
});

test("single-use-inline mutation-check survivors: write at the use, env slot before the read, pure E past a call, global store target", () => {
  assert.equal(code([decl("r1"), set("r1", mem(g("o"), "g")), ret({ k: "assign", target: id("r1"), value: { k: "bin", op: "+", left: id("r1"), right: lit("1") } })], 1), "write-at-use", "M13: a non-overwrite statement writing rX");
  assert.equal(code([decl("f"), init("r1", mem(g("o"), "g")), ret(call(id("f"), id("_e0_1", { env: true }), id("r1")))], 1), "env-slot-order", "M20: an env slot read before the read moves after the getter");
  assert.equal(code([decl("r2"), init("r1", id("r2")), ex(call(g("f"))), ret(id("r1"))], 1), "impure-cross", "M23: a pure E never crosses a call");
  assert.equal(code([decl("r1"), asg(g("r1"), lit("1")), ret(id("r1"))], 1), null, "M03: a global-marked target is no local store");
});

const THIS: Any = { k: "this" };
const optm = (obj: Any, p: string): Any => ({ k: "optmember", obj, prop: lit(p), computed: false });
const bin = (left: Any, op: string, right: Any): Any => ({ k: "bin", op, left, right });

test("single-use-inline B1: an overwrite use substitutes into the value only, never into the assignment target (plain def, hoisted let)", () => {
  const dead = [decl("r1", "r2"), set("r2", mem(THIS, "a")), set("r1", id("r2")), set("r1", mem(id("r1"), "x")), thisSet("c", id("r2"))];
  assert.equal(code(dead, 2), "site");
  assert.equal(text(applySite(dead, classifySite(dead, dead, 2) as Any)), text([decl("r1", "r2"), set("r2", mem(THIS, "a")), set("r1", mem(id("r2"), "x")), thisSet("c", id("r2"))]), "never `r2 = r2.x`");
  const live = [...dead, thisSet("d", id("r1"))];
  assert.equal(text(foldBody(live)), text([decl("r1", "r2"), set("r2", mem(THIS, "a")), set("r1", mem(id("r2"), "x")), thisSet("c", id("r2")), thisSet("d", id("r1"))]));
  const glob = [decl("r1"), set("r1", g("p")), set("r1", mem(id("r1"), "x")), thisSet("d", id("r1"))];
  assert.equal(text(foldBody(glob)), text([thisSet("d", mem(g("p"), "x"))]), "never the global store `p = p.x`; then the store folds into its read");
  // The checker refuses the bad rewrite on its own (independent of the re-derivation).
  const bad = [decl("r1", "r2"), set("r2", mem(THIS, "a")), set("r2", mem(id("r2"), "x")), thisSet("c", id("r2"))];
  assert.match(checkBody(dead, bad) ?? "", /gained a write/);
  assert.match(checkBody(glob, [decl("r1"), asg(g("p"), mem(g("p"), "x")), thisSet("d", id("r1"))]) ?? "", /gained a write/);
  assert.match(checkBody(dead, [decl("r1", "r2"), set("r2", mem(THIS, "a")), set("r1", mem(id("r2"), "x")), thisSet("c", bin(id("r2"), "+", id("r2")))]) ?? "", /read more often/, "a name read more often after");
});

test("single-use-inline B2/B3/B5: optional chain into a chain base, eval callee, crossed decl written by E", () => {
  assert.equal(code([init("r1", optm(g("a"), "b")), thisSet("c", mem(id("r1"), "c"))], 0), "optional-chain-base");
  assert.equal(code([init("r1", call(optm(g("a"), "b"))), thisSet("c", call(mem(id("r1"), "c")))], 0), "optional-chain-base");
  assert.equal(code([init("r1", mem(optm(g("a"), "b"), "d")), thisSet("c", call(id("r1")))], 0), "site", "a member callee is wrapped (0, E): the chain ends there");
  assert.equal(code([init("r1", call(optm(g("a"), "b"))), thisSet("c", call(id("r1")))], 0), "optional-chain-base");
  assert.equal(code([init("r1", optm(g("a"), "b")), ret(id("r1"))], 0), "site", "a plain read is no chain base");
  assert.equal(code([init("r1", g("eval")), ret(call(id("r1"), g("s")))], 0), "eval-callee", "indirect eval never becomes direct");
  assert.equal(code([init("r1", id("eval")), ret(call(id("r1"), g("s")))], 0), "eval-callee");
  const wz = [init("r1", { k: "assign", target: id("z"), value: lit("1") }), decl("z"), ret(id("r1"))];
  assert.equal(code(wz, 0), "impure-cross", "B5: E writes the crossed decl's name");
});

test("single-use-inline B4: the pure path crosses inert stores only (ToPrimitive order of a + 1 / b + 1)", () => {
  const body = [decl("a", "b", "r1", "r2"), set("r1", bin(id("a"), "+", lit("1"))), set("r2", bin(id("b"), "+", lit("1"))), thisSet("f", id("r1")), thisSet("g", id("r2")), thisSet("h", id("r2"))];
  assert.equal(code(body, 1), "impure-cross");
  const inert = [decl("a", "r1", "r2"), set("r1", bin(id("a"), "+", lit("1"))), set("r2", lit("2")), thisSet("f", id("r1")), thisSet("g", id("r2"))];
  assert.equal(code(inert, 1), "site");
});

test("single-use-inline review mutation survivors: init / incdec stores counted, optional spine steps, tag and new chain bases", () => {
  assert.match(checkBody([ret(lit("1"))], [init("z", lit("1")), ret(lit("1"))]) ?? "", /gained a write/, "R04: an init is a store");
  const inc = (n: string): Any => ({ k: "cond", test: id(n), then: lit("0"), else: lit("0"), incdec: "++" });
  assert.match(checkBody([decl("z"), ret(id("z"))], [decl("z"), ret(inc("z"))]) ?? "", /gained a write/, "R06: an incdec is a store");
  assert.equal(code([init("r1", { k: "optcall", callee: g("f"), args: [] }), thisSet("c", mem(id("r1"), "c"))], 0), "optional-chain-base", "R10: f?.() is an optional link");
  assert.equal(code([init("r1", mem(optm(g("a"), "b"), "d")), thisSet("c", mem(id("r1"), "c"))], 0), "optional-chain-base", "R11: the link sits below a member");
  const tag = { k: "tagged", tag: id("r1"), quasi: { k: "template", quasis: [""], exprs: [] } };
  assert.equal(code([init("r1", call(optm(g("a"), "b"))), ret(tag)], 0), "optional-chain-base", "R16: a tag is a chain base");
  assert.equal(code([init("r1", mem(optm(g("a"), "b"), "d")), ret({ k: "new", callee: id("r1"), args: [] })], 0), "optional-chain-base", "R17: a new callee is a chain base");
});
