// docs/specs/passes/20-object-literal.md — M5 rung 20. Unit tests on
// hand-built ASTs (positives: a plain three-property run, a run whose values
// are closures, integer keys, a v99 `NewObjectWithBuffer` placeholder run;
// negatives: a `PutById` run, an intervening read of the half-built object,
// a `__proto__` key, a non-contiguous run, an unstamped statement; one
// mutation the checker must reject) plus fixture-level, rung-owned
// assertions on 63 (the consolidation notes §B item 7: no exact-output
// comparison against a shared fixture's whole decompiled text).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decompile } from "../../../src/decompile.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { check } from "../../../src/passes/object-literal/check.ts";
import { objectLiteral } from "../../../src/passes/object-literal/index.ts";
import { match } from "../../../src/passes/object-literal/match.ts";
import { rewrite } from "../../../src/passes/object-literal/rewrite.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import type { FunctionCfg } from "../../../src/cfg/types.ts";
import { REGISTRY } from "../../../src/passes/registry.ts";
import { repoRoot } from "../../support/paths.ts";
import { definesAsStores } from "../../support/own-define.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const obj = (props: readonly { key: string; computed: boolean; value: Expr }[]): Expr => ({ k: "object", props });

/** A statement stamped as if the emitter had lowered `opcode` at `offset`. */
let nextOffset = 0;
const stamped = (s: Stmt, opcode: string): Stmt => {
  const offset = nextOffset;
  nextOffset += 4;
  OPCODES.set(offset, opcode);
  return { ...s, origin: { fn: 0, start: offset, end: offset + 4 } } as Stmt;
};
const OPCODES = new Map<number, string>();

const def = (reg: string, props: readonly { key: string; computed: boolean; value: Expr }[], opcode = "NewObject"): Stmt => stamped({ k: "expr", expr: { k: "assign", target: id(reg), value: obj(props) } }, opcode);
const store = (reg: string, key: string, computed: boolean, value: Expr, opcode = "PutNewOwnByIdShort"): Stmt =>
  stamped({ k: "expr", expr: { k: "assign", target: { k: "member", obj: id(reg), prop: lit(key), computed }, value } }, opcode);
/** §7 (c): a `PutOwnByVal`/`DefineOwnByVal` store whose key is a genuinely
 *  dynamic expression (`prop.k !== "lit"`) — `computedStoreOf`'s territory,
 *  not `storeOf`'s. */
const computedStore = (reg: string, keyExpr: Expr, value: Expr, opcode = "PutOwnByVal"): Stmt =>
  stamped({ k: "expr", expr: { k: "assign", target: { k: "member", obj: id(reg), prop: keyExpr, computed: true }, value } }, opcode);

/** A `PassContext` whose `cfg` answers `opcodeAt` from `OPCODES`. */
function ctxFor(): PassContext {
  const blocks = [{ instructions: [...OPCODES].map(([offset, name]) => ({ offset, name, length: 4, operands: [] })) }];
  return { functionIndex: 0, cfg: { blocks } as unknown as FunctionCfg } as PassContext;
}

function fold(list: readonly Stmt[]): readonly Stmt[] | null {
  const ctx = ctxFor();
  const m = match(list, ctx);
  if (m === null) return null;
  const after = rewrite(m);
  const v = check(list, after, ctx);
  assert.equal(v.ok, true, v.reason);
  return after;
}

// ---------------------------------------------------------------------------
// Positives.
// ---------------------------------------------------------------------------

test("object-literal folds a plain three-property NewObject run", () => {
  const list = [def("r0", []), store("r0", "x", false, id("r3")), store("r0", "y", false, id("r2")), store("r0", "tag", false, id("r1")), { k: "return", arg: id("r0") } as Stmt];
  const after = fold(list);
  assert.ok(after !== null);
  assert.equal(after.length, 2);
  const value = (after[0] as { expr: { value: Expr } }).expr.value;
  assert.equal(value.k, "object");
  assert.deepEqual(
    (value as Extract<Expr, { k: "object" }>).props.map((p) => ("k" in p ? "…" : p.key)),
    ["x", "y", "tag"],
  );
});

test("object-literal folds closure values (the literal-with-closure-values case)", () => {
  const fn = (name: string): Expr => ({ k: "func", name, params: [], body: [] });
  const list = [def("r0", []), store("r0", "name", false, lit('"counter"')), store("r0", "inc", false, fn("inc")), store("r0", "read", false, fn("read"))];
  const after = fold(list);
  assert.ok(after !== null);
  assert.equal(after.length, 1);
  const props = ((after[0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.equal(props.length, 3);
  assert.equal(props.filter((p) => !("k" in p) && p.value.k === "func").length, 2);
});

test("object-literal writes an integer key non-computed", () => {
  const list = [def("r0", []), store("r0", "1", true, id("r4"), "PutOwnByIndex"), store("r0", "0", true, id("r3"), "PutOwnByIndex"), store("r0", "len", false, id("r1"))];
  const after = fold(list);
  assert.ok(after !== null);
  const props = ((after[0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : `${p.key}/${String(p.computed)}`)),
    ["1/false", "0/false", "len/false"],
  );
});

test("object-literal replaces a NewObjectWithBuffer placeholder in place, keeping its position", () => {
  const list = [
    def("r0", [
      { key: "name", computed: false, value: lit('"counter"') },
      { key: "inc", computed: false, value: lit("null") },
      { key: "read", computed: false, value: lit("null") },
    ], "NewObjectWithBuffer"),
    store("r0", "read", false, id("r9"), "PutOwnBySlotIdx"),
    store("r0", "inc", false, id("r8"), "PutOwnBySlotIdx"),
  ];
  const after = fold(list);
  assert.ok(after !== null);
  const props = ((after[0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : p.key)),
    ["name", "inc", "read"],
  );
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : ((p.value as { name?: string; text?: string }).name ?? (p.value as { text?: string }).text))),
    ['"counter"', "r8", "r9"],
  );
});

test("object-literal folds only the prefix before an accessor define", () => {
  const list = [
    def("r0", []),
    store("r0", "plain", false, id("r2")),
    { k: "expr", expr: { k: "call", callee: { k: "member", obj: id("Object"), prop: lit("defineProperty"), computed: false }, args: [id("r0"), lit('"doubled"'), obj([])] } } as Stmt,
    store("r0", "after", false, id("r3")),
  ];
  const after = fold(list);
  assert.ok(after !== null);
  assert.equal(after.length, 3);
  const props = ((after[0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.equal(props.length, 1);
});

// ---------------------------------------------------------------------------
// Computed keys (docs/BUGS.md `object-literal-computed-key`, §7 (c)).
// ---------------------------------------------------------------------------

test("object-literal folds a PutOwnByVal store whose key is a register/free-variable ident", () => {
  const list = [def("r0", []), computedStore("r0", id("r5"), id("r1"))];
  const after = fold(list);
  assert.ok(after !== null);
  assert.equal(after!.length, 1);
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : `${p.computed}:${p.key}`)),
    ["true:r5"],
  );
});

test("object-literal folds a PutOwnByVal store whose key is a member-of-const chain", () => {
  const chain: Expr = { k: "member", obj: { k: "ident", name: "Foo" }, prop: lit("bar"), computed: false };
  const list = [def("r0", []), computedStore("r0", chain, id("r1"))];
  const after = fold(list);
  assert.ok(after !== null);
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.equal(props.length, 1);
  assert.equal("k" in props[0]! ? undefined : props[0]!.key, "Foo.bar");
});

test("object-literal folds a DefineOwnByVal store whose key is a call (already inlined by expr-rebuild)", () => {
  const call: Expr = { k: "call", callee: id("f"), args: [] };
  const after = fold([def("r0", []), computedStore("r0", call, id("r1"), "DefineOwnByVal")]);
  assert.ok(after !== null);
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.equal(props.length, 1);
  assert.equal("k" in props[0]! ? undefined : props[0]!.key, "f()");
});

test("object-literal folds a plain key followed by a computed key (order preserved, no aliasing hazard)", () => {
  const list = [def("r0", []), store("r0", "a", false, id("r1")), computedStore("r0", id("r5"), id("r2"))];
  const after = fold(list);
  assert.ok(after !== null);
  assert.equal(after!.length, 1);
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : p.key)),
    ["a", "r5"],
  );
});

test("object-literal folds two computed keys in a row (neither has the aliasing hazard)", () => {
  const list = [def("r0", []), computedStore("r0", id("r5"), id("r1")), computedStore("r0", id("r6"), id("r2"))];
  const after = fold(list);
  assert.ok(after !== null);
  assert.equal(after!.length, 1);
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : p.key)),
    ["r5", "r6"],
  );
});

// docs/specs/passes/20-object-literal.md §7 (c)'s aliasing rule: a computed
// key can alias an earlier literal key at runtime, so a computed entry only
// folds while it is the run's last fold, or every later fold is also
// computed. A *plain* key store after a computed one violates that — it
// must stay a separate, trailing statement (a prefix fold, never a wrong
// rewrite).
test("object-literal refuses a plain key store that follows a computed key (the aliasing hazard)", () => {
  const list = [def("r0", []), computedStore("r0", id("r5"), id("r1")), store("r0", "b", false, id("r2"))];
  const after = fold(list);
  assert.ok(after !== null);
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : p.key)),
    ["r5"],
  );
  assert.equal(after!.length, 2); // the literal, then the refused `.b =` store
});

test("object-literal refuses a computed-key store whose key reads the half-built object", () => {
  const list = [def("r0", []), computedStore("r0", { k: "member", obj: id("r0"), prop: lit("z"), computed: false }, id("r1"))];
  assert.equal(match(list, ctxFor()), null);
});

test("object-literal refuses a computed-key store whose value reads the half-built object", () => {
  const list = [def("r0", []), computedStore("r0", id("r5"), { k: "member", obj: id("r0"), prop: lit("z"), computed: false })];
  assert.equal(match(list, ctxFor()), null);
});

// ---------------------------------------------------------------------------
// Negatives.
// ---------------------------------------------------------------------------

// docs/DECISIONS.md D27a (supersedes the 2026-09-05 `object-literal-putbyid`
// resolution, which this test used to assert the other way round): a
// `PutById`-family store is a full `[[Set]]` and never folds, even on a
// fresh object with nothing else in the run -- an accessor installed on
// `Object.prototype` before the object existed would run on `[[Set]]` and
// not on a literal's own define (constructs/390-putbyid-fold-inherited-setter).
test("object-literal refuses a PutById run on a fresh object even for plain data keys", () => {
  const list = [def("r0", []), store("r0", "a", false, id("r1"), "PutByIdLoose"), store("r0", "b", false, id("r2"), "PutByIdLoose")];
  assert.equal(match(list, ctxFor()), null);
  for (const op of ["PutById", "PutByIdStrict", "TryPutById"]) {
    assert.equal(match([def("r0", []), store("r0", "a", false, id("r1"), op)], ctxFor()), null, op);
  }
});

// D27a: a `PutById` into a key the literal already OWNS (a v84-v96
// `NewObjectWithBuffer` placeholder) is a plain value update of an own
// writable data property -- no prototype walk -- and still folds.
test("object-literal folds a PutById fill of a key the literal already owns, and refuses a new key", () => {
  const list = [def("r0", [{ key: "a", computed: false, value: { k: "lit", text: "null" } }], "NewObjectWithBuffer"), store("r0", "a", false, id("r1"), "PutByIdLoose"), store("r0", "b", false, id("r2"), "PutByIdLoose")];
  const after = fold(list);
  assert.ok(after !== null);
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(props.map((p) => ("k" in p ? "…" : p.key)), ["a"]);
  assert.equal(after!.length, 2); // the literal, then the refused `.b =` store
});

test("object-literal refuses a PutById store's __proto__ key even on a fresh object", () => {
  const list = [def("r0", []), store("r0", "__proto__", false, id("r1"), "PutByIdLoose")];
  assert.equal(match(list, ctxFor()), null);
});

test("object-literal refuses a PutById store once an earlier value in the run could have reached Object.prototype", () => {
  // The first store is an own-define (never prototype-sensitive) and folds;
  // the second is a `PutById` and is refused (D27a: always, not only after a
  // call like this one).
  const list = [def("r0", []), store("r0", "a", false, { k: "call", callee: id("f"), args: [] }), store("r0", "b", false, id("r2"), "PutByIdLoose")];
  const after = fold(list);
  assert.ok(after !== null);
  // Only the own-define folds; the PutById store after a call is refused.
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : p.key)),
    ["a"],
  );
  assert.equal(after!.length, 2); // the literal, then the refused `.b =` store
});

test("object-literal refuses a value that reads the half-built object", () => {
  const list = [def("r0", []), store("r0", "a", false, { k: "member", obj: id("r0"), prop: lit("z"), computed: false })];
  assert.equal(match(list, ctxFor()), null);
});

test("object-literal refuses a __proto__ key in either spelling", () => {
  assert.equal(match([def("r0", []), store("r0", "__proto__", false, id("r1"))], ctxFor()), null);
  assert.equal(match([def("r0", []), store("r0", '"__proto__"', true, id("r1"))], ctxFor()), null);
});

// docs/BUGS.md `object-literal-interleaved`: an interleaved statement is no
// longer an automatic refusal — a *pure register def* commutes above the
// run when it is safe to (see `canHoist`'s doc comment); a genuinely unsafe
// one (or anything else, e.g. an unstamped store) still ends the run there.
test("object-literal hoists a pure interleaved register def above the run", () => {
  const gap = [def("r0", []), { k: "expr", expr: { k: "assign", target: id("r5"), value: lit("1") } } as Stmt, store("r0", "a", false, id("r5"))];
  const after = fold(gap);
  assert.ok(after !== null);
  // The hoisted statement stays a statement of its own, placed before the
  // rebuilt literal — it is relocated, not folded into a property.
  assert.equal(after!.length, 2);
  assert.deepEqual(after![0], gap[1]);
});

test("object-literal refuses to hoist a statement that reads the half-built object, and an unstamped store", () => {
  // `r5 = r0` is syntactically a pure register def, but `r0` is the object
  // this very run is building — hoisting it above the definition would read
  // the object before it exists.
  const selfRead = [def("r0", []), { k: "expr", expr: { k: "assign", target: id("r5"), value: id("r0") } } as Stmt, store("r0", "a", false, id("r5"))];
  assert.equal(match(selfRead, ctxFor()), null);
  const unstamped: Stmt = { k: "expr", expr: { k: "assign", target: { k: "member", obj: id("r0"), prop: lit("a"), computed: false }, value: id("r1") } };
  assert.equal(match([def("r0", []), unstamped], ctxFor()), null);
});

// docs/BUGS.md `object-literal-interleaved`, `canHoist` condition 1: a
// redefinition of a register an EARLIER fold already read (register reuse,
// `63-object-literal`'s `table` `len` property at v98/v99 in miniature) must
// not hoist — doing so would change what that earlier fold observes.
test("object-literal refuses to hoist a register redefinition an earlier fold has already read", () => {
  const list = [
    def("r0", []),
    store("r0", "a", false, id("r5")), // reads r5's first value
    { k: "expr", expr: { k: "assign", target: id("r5"), value: id("r6") } } as Stmt, // redefines r5
    store("r0", "b", false, id("r5")), // would read r5's second value
  ];
  const after = fold(list);
  assert.ok(after !== null);
  // Only `a` folds; `r5`'s redefinition and `.b =` stay separate statements.
  const props = ((after![0] as { expr: { value: Expr } }).expr.value as Extract<Expr, { k: "object" }>).props;
  assert.deepEqual(
    props.map((p) => ("k" in p ? "…" : p.key)),
    ["a"],
  );
  assert.equal(after!.length, 3); // the literal, the redefinition, `.b =`
});

test("object-literal refuses NewObjectWithParent (the prototype is a runtime value)", () => {
  assert.equal(match([def("r0", [], "NewObjectWithParent"), store("r0", "a", false, id("r1"))], ctxFor()), null);
});

test("object-literal is a fixed point (PL-08)", () => {
  const list = [def("r0", []), store("r0", "x", false, id("r3")), store("r0", "y", false, id("r2"))];
  const once = fold(list);
  assert.ok(once !== null);
  assert.equal(match(once, ctxFor()), null);
});

// ---------------------------------------------------------------------------
// The checker rejects a mutated writer.
// ---------------------------------------------------------------------------

test("object-literal check rejects a reordered property list", () => {
  const list = [def("r0", []), store("r0", "x", false, id("r3")), store("r0", "y", false, id("r2"))];
  const ctx = ctxFor();
  const m = match(list, ctx);
  assert.ok(m !== null);
  const bad = rewrite({ ...m, data: { ...m.data, props: [...m.data.props].reverse() } });
  const v = check(list, bad, ctx);
  assert.equal(v.ok, false);
  assert.match(v.reason ?? "", /key\/order/);
});

test("object-literal check rejects dropping one store too many", () => {
  const list = [def("r0", []), store("r0", "x", false, id("r3")), store("r0", "y", false, id("r2")), { k: "return", arg: id("r0") } as Stmt];
  const ctx = ctxFor();
  const m = match(list, ctx);
  assert.ok(m !== null);
  const bad = rewrite({ ...m, data: { ...m.data, storeCount: m.data.storeCount + 1 } });
  assert.equal(check(list, bad, ctx).ok, false);
});

// ---------------------------------------------------------------------------
// Fixture-level, rung-owned assertions (CONSOLIDATION §B item 7).
// ---------------------------------------------------------------------------

const FIXTURE = join(repoRoot(), "tests", "fixtures", "constructs", "63-object-literal");

function js(version: string, skip: readonly string[] = []): string {
  return definesAsStores(decompile(readFileSync(join(FIXTURE, `${version}.hbc`)), { resolveV98Ambiguity: true, passes: skip.length > 0 ? { skip } : {} }).code);
}

test("object-literal registers in the ladder between optional-chain and jsx-recover", () => {
  assert.equal(objectLiteral.stage, "B");
  const rung = REGISTRY.find((p) => p.name === objectLiteral.name)!;
  assert.deepEqual([...rung.before!], ["jsx-recover", "var-naming"]);
  assert.ok(rung.after!.includes("expr-rebuild"));
});

for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`object-literal rebuilds the fixture's literals at ${version}`, () => {
    const on = js(version);
    const off = js(version, ["object-literal"]);
    // Rung-owned property 1: the baseline builds `point` as a definition plus
    // one store per property (v84/94/96: `= {}`; v98/99: a
    // `NewObjectWithBuffer` literal of placeholders). With the rung on, no
    // `.tag =` store survives anywhere and the literal carries all three.
    assert.match(off, /\.tag = /);
    assert.doesNotMatch(on, /\.tag = /);
    assert.match(on, /\{x: [^\n]+, y: [^\n]+, tag: [^\n]+\}/);
    // Rung-owned property 2: the closure-valued literal is one statement.
    // (closure-inline, spec 32, may put the closure itself in the literal)
    assert.match(on, /\{name: "counter", inc: (?:\w+, read: \w+\}|function \w+\()/);
    assert.match(on, /read: (?:\w+\}|function \w+\()/);
    assert.doesNotMatch(on, /\.inc = \w+;/);
    // Rung-owned property 3: strictly fewer own-property store statements and
    // strictly fewer lines than with the rung skipped. (A count, not a
    // literal-text comparison — CONSOLIDATION §B item 7.)
    const stores = (s: string): number => (s.match(/^\s*\w+(?:\.\w+|\[\d+\]) = [^\n]*;$/gm) ?? []).length;
    assert.ok(stores(on) < stores(off), `expected fewer property stores with the rung on (${stores(on)} vs ${stores(off)})`);
    assert.ok(on.split("\n").length < off.split("\n").length);
  });

  test(`object-literal refuses the fixture's negative controls at ${version}`, () => {
    const on = js(version);
    // D: `.a` is a `PutById`-family store, which never folds (DECISIONS
    // D27a, superseding the 2026-09-05 `object-literal-putbyid` fold); `.b`
    // reads the half-built object (precondition 6) and stays a store too.
    assert.match(on, /= \{\};\n(?:\s*(?:let |const |var )?\w+ = [^\n]*;\n)?\s*\w+\.a = [^\n]*;\n\s*\w+\.b = \w+\.a /);
    assert.doesNotMatch(on, /= \{a: /);
    // E: the accessor still goes through Object.defineProperty, and the
    // property after it is still a separate store.
    assert.match(on, /Object\.defineProperty\([^\n]*"doubled"/);
    // docs/BUGS.md 2026-09-01 "register prologue" (F26): the intervening
    // store may now be a register's own first-definition `let rN = …;`
    // instead of a bare `rN = …;` (the prologue no longer hoists a register
    // whose first def is this plain a top-level statement) — either form is
    // fine, the property under test is only that `.after` is still a
    // separate statement.
    // (since closure-inline, spec 32, the getter may be an inline function
    // expression, so the call can span lines)
    assert.match(on, /Object\.defineProperty\([\s\S]*?\);\n\s*((?:let |const |var )?\w+ = [^\n]*;\n\s*)?\w+\.after = /);
    // F: the object escapes mid-run, so `second` is never folded in.
    assert.match(on, /\.second = /);
  });
}

// ---------------------------------------------------------------------------
// Computed-key fixture (docs/BUGS.md `object-literal-computed-key`, §7 (c)):
// tests/fixtures/constructs/77-object-literal-computed.
// ---------------------------------------------------------------------------

const COMPUTED_FIXTURE = join(repoRoot(), "tests", "fixtures", "constructs", "77-object-literal-computed");

function jsComputed(version: string, skip: readonly string[] = []): string {
  return definesAsStores(decompile(readFileSync(join(COMPUTED_FIXTURE, `${version}.hbc`)), { resolveV98Ambiguity: true, passes: skip.length > 0 ? { skip } : {} }).code);
}

for (const version of ["v84", "v94", "v96", "v98", "v99"]) {
  test(`object-literal folds computed-key stores at ${version}`, () => {
    const on = jsComputed(version);
    const off = jsComputed(version, ["object-literal"]);
    // G: a single computed-key store folds into a one-property literal; no
    // separate `[a1] = a2`-style store survives.
    assert.match(on, /=\s*\{\[\w+\]:\s*\w+\};/);
    // (constructs/770: unfolded, a dynamic-key define prints as an all-true
    // `Object.defineProperty`, never the [[Set]] `o[k] = v`.)
    assert.match(off, /Object\.defineProperty\(\w+, \w+, \{value: \w+, writable: true, enumerable: true, configurable: true\}\);/);
    // H: the key expression is a call result (via `expr-rebuild`'s own
    // single-use adjacency inline), folded the same way.
    assert.match(on, /=\s*\{\[[^\n]*\]:\s*\w+\};/);
    // I: a plain key followed by a computed one both fold into ONE literal
    // with two properties, in source order.
    assert.match(on, /\{a:\s*[^\n]+,\s*\[\w+\]:\s*100\}/);
    // Rung-owned count: strictly fewer own-property store statements survive
    // with the rung on than off (a count, not a literal-text comparison —
    // CONSOLIDATION §B item 7).
    const stores = (s: string): number => (s.match(/^\s*(?:\w+(?:\.\w+|\[[^\n]*\]) = [^\n]*|Object\.defineProperty\([^\n]*\));$/gm) ?? []).length;
    assert.ok(stores(on) < stores(off), `expected fewer property stores with the rung on (${stores(on)} vs ${stores(off)})`);
  });

  test(`object-literal refuses the aliasing hazard at ${version}`, () => {
    const on = jsComputed(version);
    // J: `aliasRisk` — the computed key folds into a one-property literal,
    // but the plain `b` key AFTER it must stay a separate, trailing store
    // (it might alias the computed key at runtime, and this rung cannot
    // prove it does not — docs/specs/passes/20-object-literal.md §7).
    assert.match(on, /=\s*\{\[\w+\]:\s*\w+\s*\+\s*1\};\n(?:\s*(?:let |const |var )?\w+ = [^\n]*;\n)?\s*\w+(?:\.b|\["b"\]) = /);
  });
}
