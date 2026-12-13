// closure-naming (docs/specs/passes/38-closure-naming.md, ladder section 5.4,
// catalogue R5's cross-function part): an env slot that holds one named
// closure, stored once before anything can read it, takes that closure's
// name in every function touching it. Fixture 860 carries the positive case
// and the four refusals (two stores, read before the store, a shadowing
// inner binding, a global with the closure's name).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { runTier, hbc2jsDecompiler } from "../../../src/harness/tiers.ts";
import { VERDICT } from "../../../src/harness/ladder.ts";

const FIXTURE = "860-closure-naming-decl-alias";
const VERSIONS = [84, 94, 96, 98, 99];
const code = (v: number): string =>
  decompile(new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", FIXTURE, `v${v}.hbc`))), { moduleName: FIXTURE, resolveV98Ambiguity: true }).code;
/** The text of top-level source function `name` (4-space indent in the module wrapper). */
const fnText = (out: string, name: string): string => {
  const i = out.indexOf(`\n    function ${name}(`);
  assert.ok(i >= 0, `function ${name} not found`);
  const j = out.indexOf("\n    function ", i + 1);
  return out.slice(i, j < 0 ? undefined : j);
};
const SLOT = /\b_e\d+_\d+\b/;

// v98/v99 inline `helper`/`runner`/`note` into their callers (no slot is left
// to name), so the positive shape exists at v84/v94/v96 only.
test("closure-naming: fixture 860 names the once-stored closure slots in every function touching them", () => {
  for (const v of [84, 94, 96]) {
    const out = code(v);
    const outer = fnText(out, "outer");
    assert.doesNotMatch(outer, /_e\d+_\d+ = (helper|runner);/, `v${v} outer: slot store left:\n${outer}`);
    assert.match(outer, /return runner\(a1\) \+ helper\(1\);/, `v${v} outer: tick not renamed:\n${outer}`);
    assert.match(outer, /\+ helper\(a1\)/, `v${v} outer: runner not renamed:\n${outer}`);
    const early = fnText(out, "early");
    assert.doesNotMatch(early, /_e\d+_\d+ = note;/, `v${v} early: note slot not named:\n${early}`);
    assert.match(early, /note\("x"\)[^]*note\("y"\)/, `v${v} early: note slot not named in both closures:\n${early}`);
  }
});

test("closure-naming: fixture 860 refusals keep `_eD_S` (two stores, read before store, shadow, global clash)", () => {
  for (const v of VERSIONS) {
    const out = code(v);
    assert.match(fnText(out, "twice"), SLOT, `v${v} twice renamed a twice-stored slot`);
    // v98/v99 fold `typeof later` to a constant: no read precedes the store
    // at run time there, so only v84-v96 carry the refusal.
    if (v <= 96) assert.match(fnText(out, "early"), /_e\d+_\d+ = laterFn;/, `v${v} early: slot read before its store was renamed`);
    // The refused slot keeps its `_eD_S` store. (Was "no owner-level
    // `function fmt(`"; since fn-naming's scope-exact check (fixture 730) the
    // owner's own closure is legitimately declared `fmt` while the slot stays
    // `_eD_S`, so the declaration is no longer a proxy for a rename.)
    assert.match(fnText(out, "shadowed"), /_e\d+_\d+ = fmt;/, `v${v} shadowed: slot renamed under a shadowing binding`);
    assert.doesNotMatch(fnText(out, "clash"), /\n {6}function tag\(/, `v${v} clash: slot renamed onto a global's name`);
  }
});

test("closure-naming: fixture 860 is T2 PASS at every version", async () => {
  const report = await runTier({ tier: "gate", decompiler: hbc2jsDecompiler, only: [FIXTURE], versions: VERSIONS });
  const bad = report.results.filter((r) => r.verdict !== VERDICT.PASS).map((r) => `${r.fixture.name}: ${r.verdict}`);
  assert.deepEqual(bad, []);
  assert.ok(report.results.length >= 5, `only ${report.results.map((r) => r.fixture.name).join(",")} ran`);
});

// --- hand-built hygiene (fixture 860's `shadowed` never reaches this rung:
// fn-naming already refuses the outer `fmt`, so the inner-binding guard is
// pinned on a hand-built owner body) ------------------------------------------
import type { Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { classify } from "../../../src/passes/closure-naming/match.ts";
import type { PassContext } from "../../../src/passes/types.ts";

const ctxFor = (): PassContext => ({ functionIndex: 1, fnParams: { names: [], simple: true }, module: { closureSlotNames: () => [{ slotName: "_e1_0", name: "helper" }] } } as unknown as PassContext);
const fn = (name: string, body: readonly Stmt[]): Stmt => ({ k: "func", name, params: [], body });
const owner = (inner: readonly Stmt[]): Stmt[] => [
  { k: "decl", kind: "let", names: ["_e1_0"] },
  fn("helper", [{ k: "return", arg: lit("1") }]),
  { k: "expr", expr: { k: "assign", target: id("_e1_0"), value: id("helper") } },
  fn("use", [...inner, { k: "return", arg: { k: "call", callee: id("_e1_0"), args: [] } as never }]),
];
const verdict = (body: readonly Stmt[]): string => {
  const r = classify(body, ctxFor())[0]!;
  return r.ok ? "ok" : r.reason;
};

test("closure-naming: a nested binding of the name refuses; a string or comment mentioning it does not", () => {
  assert.equal(verdict(owner([])), "ok");
  assert.equal(verdict(owner([fn("helper", [])])), "nested-occurrence");
  assert.equal(verdict(owner([{ k: "decl", kind: "let", names: ["helper"] }])), "nested-occurrence");
  assert.equal(verdict(owner([{ k: "expr", expr: id("helper") }])), "nested-occurrence");
  assert.equal(verdict(owner([{ k: "expr", expr: lit('"helper"') }, { k: "comment", text: 'fn#2 "helper"' }])), "ok");
  assert.equal(verdict(owner([{ k: "raw", text: "x" }])), "nested-occurrence");
});

// v2 (spec 38 section 5): an unrelated call before the store is fine; a call
// of a closure that reads the slot still refuses.
test("closure-naming: a call before the store refuses only when it can reach a closure reading the slot", () => {
  const b = owner([]);
  b.splice(2, 0, { k: "expr", expr: { k: "call", callee: id("peek"), args: [] } as never });
  assert.equal(verdict(b), "ok");
  b.splice(2, 1, { k: "expr", expr: { k: "call", callee: id("use"), args: [] } as never });
  assert.equal(verdict(b), "read-before-store");
});

// v3 (spec 38 section 7, land2-1213): clospos-1213 prints a closure created
// off the entry block as an expression at its site, so the store is
// `let fn = function NAME() {...}; slot = fn;` (or `slot = function NAME`).
import { applyRenames } from "../../../src/passes/closure-naming/rewrite.ts";
import { printProgram } from "../../../src/emit/print.ts";

const fexpr = (name: string | null, body: readonly Stmt[]) => ({ k: "func", name, params: [], body }) as never;
const exprOwner = (value: "alias" | "direct", selfRef = false, extra: readonly Stmt[] = []): Stmt[] => {
  const f = fexpr("helper", [{ k: "return", arg: selfRef ? id("helper") : lit("1") }]);
  return [
    { k: "decl", kind: "let", names: ["_e1_0"] },
    ...(value === "alias" ? [{ k: "init", kind: "let", name: "fn", value: f } as Stmt] : []),
    { k: "expr", expr: { k: "assign", target: id("_e1_0"), value: value === "alias" ? id("fn") : f } },
    fn("use", [{ k: "return", arg: { k: "call", callee: id("_e1_0"), args: [] } as never }]),
    ...extra,
  ];
};
const renamed = (body: readonly Stmt[]): string => {
  const r = classify(body, ctxFor())[0]!;
  assert.ok(r.ok, `refused: ${r.ok ? "" : r.reason}`);
  return printProgram(applyRenames(body, [r.rename]));
};

test("closure-naming v3: a function-expression store (alias or direct) names the slot; the store becomes NAME = function", () => {
  for (const shape of ["alias", "direct"] as const) {
    const out = renamed(exprOwner(shape));
    assert.match(out, /let helper;/, out);
    assert.match(out, /helper = function \(\) \{|helper = function\(\) \{/, out);
    assert.match(out, /return helper\(\);/, out);
    assert.doesNotMatch(out, /_e1_0|\bfn\b/, out);
  }
  // The inner name stays when the body refers to it (its own binding).
  assert.match(renamed(exprOwner("alias", true)), /helper = function helper\(\)/);
});

test("closure-naming v3: the expression shape refuses when the alias or the name is used elsewhere", () => {
  const read = (n: string): Stmt => ({ k: "expr", expr: { k: "call", callee: id(n), args: [] } as never });
  assert.equal(verdict(exprOwner("alias", false, [read("fn")])), "alias-store");
  assert.equal(verdict(exprOwner("alias", false, [read("helper")])), "nested-occurrence");
  assert.equal(verdict(exprOwner("direct", false, [fn("other", [read("helper")])])), "nested-occurrence");
});

// Slot-order obligation (spec 38 section 7, land2-1213): renaming a slot must
// not change the recompile. hermesc gives a hoisted `function NAME` binding
// the LAST environment slot and creates it in the prologue, so a slot folded
// into the declaration reorders every LoadFromEnvironment index (rn-template
// lost 339 round-trip-exact functions). Pinned as: every function that
// round-trips exactly with closure-naming skipped still does with it on.
import { compileWithHermesc, findHermesc, normaliseModule } from "../../../src/harness/roundtrip.ts";
import { parseHbc } from "../../../src/parse/module.ts";

function exactNames(fixture: string, v: number, skip: readonly string[]): Set<string> | null {
  const hc = findHermesc(v);
  if (hc === null) return null;
  const orig = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", fixture, `v${v}.hbc`)));
  const out = decompile(orig, { moduleName: fixture, resolveV98Ambiguity: true, passes: { skip: [...skip] } }).code;
  const c = compileWithHermesc(hc, out, "m.js");
  assert.ok(c.ok, c.ok ? "" : c.error);
  const want = normaliseModule(parseHbc(orig), { strong: true });
  const got = new Set(normaliseModule(parseHbc(c.bytes), { strong: true }));
  const exact = new Set<string>();
  for (const m of out.matchAll(/\/\/ fn#(\d+) "([^"]+)"/g)) if (got.has(want[Number(m[1])]!)) exact.add(`fn#${m[1]} ${m[2]}`);
  return exact;
}

// Fixture 970 (cnhoist-1213): a renamed closure called `k` -- the AST's own
// kind key -- kept its inner name, so its renamed self-reference bound to the
// function-expression name and the recompile gained an environment slot.
test("closure-naming: a rename never costs round-trip identity (env slot order kept; fixtures 860, 910, 912, 970)", (t) => {
  for (const fixture of ["860-closure-naming-decl-alias", "910-closure-naming-escape-call", "912-closure-naming-try-block", "970-closure-naming-hoisted-neighbour"]) {
    for (const v of [84, 94, 96, 98, 99]) {
      const off = exactNames(fixture, v, ["closure-naming"]);
      if (off === null) return void t.skip(`hermesc v${v} not available`);
      const on = exactNames(fixture, v, [])!;
      const lost = [...off].filter((n) => !on.has(n));
      assert.deepEqual(lost, [], `${fixture} v${v}: closure-naming lost round-trip identity`);
    }
  }
});

// Fixture 970 (cnhoist-1213): the inner-name decision must be identifier
// exact; a JSON text search matched the `"k"` kind key of every AST node.
import { identIn } from "../../../src/passes/closure-naming/match.ts";
test("closure-naming: a closure named `k` keeps its inner name only for a real `k` reference (fixture 970)", () => {
  const fn = (body: unknown[]) => ({ k: "func", name: "k", params: [], body }) as unknown as Parameters<typeof identIn>[0];
  const ret = (e: unknown) => ({ k: "return", arg: e });
  assert.equal(identIn(fn([ret({ k: "ident", name: "_e1_5" })]), "k"), false);
  assert.equal(identIn(fn([ret({ k: "ident", name: "k" })]), "k"), true);
  assert.equal(identIn(fn([ret({ k: "member", obj: { k: "ident", name: "o" }, prop: { k: "lit", text: "k" }, computed: false })]), "k"), false);
});
