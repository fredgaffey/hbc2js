// ACCEPTANCE: rung `public-fields` (stage B) -- spec 24 section 13, design
// parked-followups Item 1. One case per match condition (M1-M5, L2-L5), the
// writer's constructor drop, idempotence (PL-08), the checker rejecting a
// hand-built bad rewrite, and two end-to-end fixture properties at v99.
// Behaviour preservation end to end is T2 on constructs 1800-1816.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import { repoRoot } from "../../support/paths.ts";
import { seededDefine, seededDefineOf } from "../../../src/passes/ast.ts";
import { foldAll, foldClass, reachesThis, type LiftEnv } from "../../../src/passes/public-fields/match.ts";
import { checkClasses } from "../../../src/passes/public-fields/check.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const OPS = new WeakMap<object, string>();
const env = (names: Record<number, string> = {}): LiftEnv => ({ opcodeOf: (s) => OPS.get(s) ?? null, functionName: (n) => names[n] ?? null });
const lit = (text: string): Any => ({ k: "lit", text });
const id = (name: string): Any => ({ k: "ident", name });
const call = (name: string, ...args: Any[]): Any => ({ k: "call", callee: id(name), args });
const seed = (...kv: [string, Any][]): Any => seededDefine({ k: "object", props: kv.map(([key, value]) => ({ key, computed: false, value })) });
const store = (key: string, value: Any, op = "PutOwnBySlotIdx"): Any => {
  const s = { k: "expr", expr: { k: "assign", target: { k: "member", obj: { k: "this" }, prop: lit(key), computed: false }, value } };
  OPS.set(s, op);
  return s;
};
const cls = (body: Any[], opts: { params?: string[]; superClass?: Any; extra?: Any[] } = {}): Any => ({
  k: "class", name: "C", superClass: opts.superClass ?? null,
  members: [...(opts.extra ?? []), { kind: "method", static: false, computed: false, key: id("constructor"), value: { k: "func", name: null, params: (opts.params ?? []).map((name) => ({ name })), body: [{ k: "comment", text: 'fn#2 "C"' }, { k: "directive", text: "use strict" }, ...body] } }],
});
const fields = (c: Any): string[] => c.members.filter((m: Any) => m.kind === "field").map((m: Any) => `${m.key.text}=${m.value === null ? "" : m.value.k === "lit" ? m.value.text : m.value.k}`);
const ctorOf = (c: Any): Any => c.members.find((m: Any) => m.key.k === "ident" && m.key.name === "constructor");
const fold = (c: Any, e = env()): Any => foldClass(c, e);

test("public-fields M1/M2: a derived class or a constructor without the seed is not a site", () => {
  assert.equal(fold(cls([seed(["a", lit("1")])], { superClass: id("B") })), null);
  assert.equal(fold(cls([store("a", lit("1"))])), null);
});

test("public-fields M3/M4/M5: refusals PF-K, PF-M, PF-V", () => {
  assert.equal(fold(cls([seed(["constructor", lit("1")])])).code, "PF-K");
  assert.equal(fold(cls([seed(['"__proto__"', lit("1")])])).code, "PF-K");
  assert.equal(fold(cls([seed(["a", lit("1")])], { extra: [{ kind: "field", static: false, computed: false, key: lit('"#p"'), value: call("f") }] })).code, "PF-M");
  assert.equal(fold(cls([seed(["a", lit("1")])], { extra: [{ kind: "field", static: false, computed: false, key: lit('"a"'), value: null }] })).code, "PF-M");
  assert.equal(fold(cls([seed(["a", call("f")])])).code, "PF-V");
});

test("public-fields: constants become fields in seed order; a parameterless empty constructor is dropped", () => {
  const out = fold(cls([seed(["a", lit("1")], ['"a-b"', lit('"x"')], ["0", lit("2")], ["u", id("undefined")])])).cls;
  assert.deepEqual(fields(out), ['"a"=1', '"a-b"="x"', "0=2", '"u"=']);
  assert.equal(ctorOf(out), undefined);
  const kept = fold(cls([seed(["a", lit("1")])], { params: ["a1"] })).cls;
  assert.notEqual(ctorOf(kept), undefined, "C.length is the param count: keep it");
});

test("public-fields L2: own-store placeholders lift in order; a [[Set]] (PutById) or out-of-order store stops the prefix", () => {
  const ok = fold(cls([seed(["a", lit("null")], ["b", lit("null")]), store("a", call("f")), store("b", call("g"))])).cls;
  assert.deepEqual(fields(ok), ['"a"=call', '"b"=call']);
  const set = fold(cls([seed(["a", lit("1")]), store("a", lit("2"), "PutById")])).cls;
  assert.deepEqual(fields(set), ['"a"=1']);
  assert.equal(ctorOf(set).value.body.filter((s: Any) => s.k === "expr").length, 1, "the user store stays in the constructor");
  const rev = fold(cls([seed(["a", lit("null")], ["b", lit("null")]), store("b", call("g")), store("a", call("f"))])).cls;
  assert.deepEqual(fields(rev), ['"a"=null', '"b"=call']);
});

test("public-fields L3: an initialiser naming a constructor local stops; one adjacent single-use register is claimed", () => {
  const local = fold(cls([seed(["a", lit("null")]), store("a", id("a1"))], { params: ["a1"] })).cls;
  assert.deepEqual(fields(local), ['"a"=null']);
  const pair = fold(cls([seed(["a", lit("null")]), { k: "init", kind: "let", name: "r1", value: call("f") }, store("a", id("r1"))])).cls;
  assert.deepEqual(fields(pair), ['"a"=call']);
  assert.equal(ctorOf(pair), undefined);
});

test("public-fields L4: an initialiser evaluating `this` stops the prefix; `this` inside a nested function does not", () => {
  const t = fold(cls([seed(["a", lit("null")]), store("a", call("f", { k: "this" }))])).cls;
  assert.deepEqual(fields(t), ['"a"=null']);
  const fn = { k: "func", name: "g", params: [], body: [{ k: "return", arg: { k: "this" } }] };
  assert.deepEqual(fields(fold(cls([seed(["a", lit("null")]), store("a", fn)])).cls), ['"a"=func']);
});

test("public-fields L5: an anonymous closure lifts only when its bytecode name is the key", () => {
  const anon = { k: "func", name: null, params: [], body: [{ k: "comment", text: 'fn#5 "f"' }] };
  assert.deepEqual(fields(fold(cls([seed(["f", lit("null")]), store("f", anon)]), env({ 5: "f" })).cls), ['"f"=func']);
  assert.deepEqual(fields(fold(cls([seed(["f", lit("null")]), store("f", anon)]), env({ 5: "" })).cls), ['"f"=null']);
});

test("public-fields PL-08: a second run is a no-op; the checker rejects a `this` initialiser and reordered keys", () => {
  const before = cls([seed(["a", lit("null")], ["b", lit("1")]), store("a", call("f"))]);
  const tree: Any[] = [{ k: "expr", expr: before }];
  const once = foldAll(tree, env());
  assert.deepEqual(once.folded, ["C"]);
  assert.deepEqual(foldAll(once.after, env()).folded, []);
  const good = (once.after[0] as Any).expr;
  assert.equal(checkClasses([before], [good]), null);
  const withThis = { ...good, members: good.members.map((m: Any, i: number) => (i === 0 ? { ...m, value: call("f", { k: "this" }) } : m)) };
  assert.match(checkClasses([before], [withThis]) ?? "", /this/);
  const swapped = { ...good, members: [good.members[1], good.members[0], ...good.members.slice(2)] };
  assert.match(checkClasses([before], [swapped]) ?? "", /seed keys/);
});

const js = (fixture: string): string => decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, "v99.hbc"))), { resolveV98Ambiguity: true, passes: {} }).code;

test("public-fields: 1045 v99 declares its fields; 1816 v99 keeps the user's [[Set]] store in the constructor", () => {
  const a = js("1045-class-field-seed-define");
  assert.doesNotMatch(a, /getOwnPropertyDescriptors/);
  assert.match(a, /^ {2}a = 1;$/m);
  const b = js("1816-public-field-decl-mixed-prefix");
  assert.doesNotMatch(b, /getOwnPropertyDescriptors/);
  assert.match(b, /this\.b = /);
});

// Review of public-fields-1214 (reviews/review-public-fields.md).

test("public-fields review F1: a hand-written statement that prints like the seed is not a seed", () => {
  const objectCall = (name: string, args: Any[]): Any => ({ k: "call", callee: { k: "member", obj: id("Object"), prop: lit(name), computed: false }, args });
  const lookalike: Any = { k: "expr", expr: objectCall("defineProperties", [{ k: "this" }, objectCall("getOwnPropertyDescriptors", [{ k: "object", props: [{ key: "a", computed: false, value: lit("1") }] }])]) };
  assert.equal(seededDefineOf(lookalike), null);
  assert.equal(fold(cls([lookalike])), null);
  assert.notEqual(seededDefineOf(seed(["a", lit("1")])), null, "the statement ctor-this wrote is still recognised");
});

test("public-fields review F2: the checker's closedness re-proof reads the ORIGINAL constructor", () => {
  const before = cls([seed(["a", lit("null")]), { k: "init", kind: "let", name: "r1", value: call("f") }, store("a", id("r1"))]);
  // A wrong rewrite: the initialiser names the constructor register, and the
  // constructor (now empty) is dropped, so the rewritten class binds nothing.
  const bad = { ...before, members: [{ kind: "field", static: false, computed: false, key: lit('"a"'), value: { k: "call", callee: id("g"), args: [id("r1")] } }] };
  assert.match(checkClasses([before], [bad]) ?? "", /constructor local/);
});

test("public-fields review F3: a seeded class nested in a seeded class's method folds both", () => {
  const inner = cls([seed(["b", lit("2")])]);
  const method = { kind: "method", static: false, computed: false, key: lit('"make"'), value: { k: "func", name: null, params: [], body: [{ k: "return", arg: inner }] } };
  const outer = cls([seed(["a", lit("1")])], { extra: [method] });
  const out = foldAll([{ k: "expr", expr: outer }], env());
  assert.equal(out.folded.length, 2);
  const a = (out.after[0] as Any).expr;
  assert.deepEqual(fields(a), ['"a"=1']);
  const m = a.members.find((x: Any) => x.kind === "method");
  assert.deepEqual(fields(m.value.body[0].arg), ['"b"=2']);
});

test("public-fields review F4: an existing identifier-keyed instance field conflicts with a seed key (PF-M)", () => {
  assert.equal(fold(cls([seed(["a", lit("1")])], { extra: [{ kind: "field", static: false, computed: false, key: id("a"), value: null }] })).code, "PF-M");
});

test("public-fields review F7: reachesThis treats a nested function as opaque (an arrow rung must run after public-fields)", () => {
  assert.equal(reachesThis(call("f", { k: "this" })), true);
  assert.equal(reachesThis({ k: "func", name: null, params: [], body: [{ k: "return", arg: { k: "this" } }] }), false);
  assert.equal(reachesThis(call("f", { k: "func", name: null, params: [], body: [{ k: "return", arg: { k: "this" } }] })), false);
});

// single-use-1214 part (2): inert register stores between the seed and the
// stores do not end the prefix (orchestrator decision; design
// single-use-register-inliner, corrections (2)).

test("public-fields inert prefix: literal / undefined / declared register / globalThis / this stores are skipped", () => {
  const init = (name: string, value: Any): Any => ({ k: "init", kind: "let", name, value });
  const asg = (name: string, value: Any): Any => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
  const body = [seed(["first", lit("null")], ["k", lit("2")]), init("r3", id("globalThis")), init("r1", id("undefined")), asg("r3", id("r1")), init("r4", { k: "this" }), asg("r6", lit("7")), { k: "decl", kind: "let", names: ["r6"] }, store("first", call("note", lit('"first"'))), store("k", call("g"))];
  const out = fold(cls(body));
  assert.deepEqual(fields(out.cls), ["\"first\"=call", "\"k\"=call"]);
  const left = ctorOf(out.cls).value.body.filter((s: Any) => s.k !== "comment" && s.k !== "directive");
  assert.deepEqual(left, body.slice(1, 7), "the inert stores stay in the constructor, in order");
  assert.deepEqual(foldAll([{ k: "expr", expr: cls(body) }], env()).folded, ["C"]);
});

test("public-fields inert prefix: an impure store, a TDZ register read, a global or member read still end the prefix", () => {
  const init = (name: string, value: Any): Any => ({ k: "init", kind: "let", name, value });
  const asg = (name: string, value: Any): Any => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
  const ends = (s: Any): void => {
    const out = fold(cls([seed(["first", lit("null")]), s, store("first", call("note"))]));
    assert.ok(out === null || !("cls" in out) || fields(out.cls)[0] === "\"first\"=null", JSON.stringify(s));
  };
  ends(asg("r3", { k: "call", callee: { k: "member", obj: id("r5"), prop: lit("push"), computed: false }, args: [lit('"ctor"')] }));
  ends(asg("r3", id("r9")));
  ends(asg("r3", { k: "ident", name: "log", global: true }));
  ends(asg("r3", { k: "ident", name: "globalThis", global: true }));
  ends(asg("r3", { k: "member", obj: id("globalThis"), prop: lit("x"), computed: false }));
  ends(asg("x", lit("1")));
  ends(asg("r3", lit("`t${a}`")));
  // A lifted initialiser that would read an inert-stored register is refused
  // by closedness (L3), not by the inert skip.
  const reads = fold(cls([seed(["first", lit("null")]), init("r3", lit("1")), store("first", call("note", id("r3")))]));
  assert.equal(fields(reads.cls)[0], "\"first\"=null");
});
