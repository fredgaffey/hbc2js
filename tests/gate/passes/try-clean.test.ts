// ACCEPTANCE: spec 22 — docs/specs/passes/22-try-shape-try-clean.md, rung
// `try-clean` (stage B). Still loaded through a *non-literal* dynamic import for
// consistency with the rest of the file's history.
//
// Unit tests on hand-built statement lists (the liveness rules of spec 22
// section 4.2 and the checker of section 6.2) plus rung-owned property
// assertions on fixtures 12-16 (counts and regexes on the diff, never a
// whole-output comparison — CLAUDE.md testing rules / CONSOLIDATION section B
// item 7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ladderEntry } from "../../support/ladder.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decompile } from "../../../src/decompile.ts";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { repoRoot } from "../../support/paths.ts";


/** Non-literal specifier: TypeScript cannot resolve it, so this file
 *  typechecks before src/passes/try-clean exists. */
const DIR = ["..", "..", "..", "src", "passes", "try-clean"].join("/");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

async function rung(): Promise<{ match: Any; rewrite: Any; check: Any; tryClean: Any }> {
  const [m, r, c, i] = await Promise.all([import(`${DIR}/match.ts`), import(`${DIR}/rewrite.ts`), import(`${DIR}/check.ts`), import(`${DIR}/index.ts`)]);
  return { match: (m as Any).match, rewrite: (r as Any).rewrite, check: (c as Any).check, tryClean: (i as Any).tryClean };
}

// --- hand-built AST helpers -------------------------------------------------

const id = (name: string): Expr => ({ k: "ident", name });
const num = (v: number): Expr => ({ k: "lit", text: String(v) });
const set = (target: Expr, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target, value } });
const pc = (n: number): Stmt => set(id("__pc"), num(n));
const excCopy = (p: string): Stmt => set(id("__exc"), id(p));
const pcFrame: Stmt = { k: "init", kind: "let", name: "__pc", value: { k: "unary", op: "-", arg: num(1) } };
const excFrame: Stmt = { k: "decl", kind: "let", names: ["__exc"] };
/** `if (!(__pc >= lo && __pc <= hi)) { throw p; }` — the emitter's range guard. */
const guardOf = (lo: number, hi: number, p: string): Stmt => ({
  k: "if",
  test: { k: "unary", op: "!", arg: { k: "logical", op: "&&", left: { k: "bin", op: ">=", left: id("__pc"), right: num(lo) }, right: { k: "bin", op: "<=", left: id("__pc"), right: num(hi) } } },
  then: [{ k: "throw", arg: id(p) }],
  else: [],
});
const tryStmt = (block: readonly Stmt[], param: string, handler: readonly Stmt[]): Stmt => ({ k: "try", block, param, handler });

/** Count every `__pc = n` store, at any depth. */
function countStores(list: readonly Stmt[], name: string): number {
  let n = 0;
  const walkE = (e: Expr): void => {
    if (e.k === "assign" && e.target.k === "ident" && e.target.name === name) n++;
    for (const v of Object.values(e as unknown as Record<string, unknown>)) {
      if (v !== null && typeof v === "object") {
        if (Array.isArray(v)) v.forEach((x) => typeof x === "object" && x !== null && "k" in x && walkE(x as Expr));
        else if ("k" in (v as object)) walkE(v as Expr);
      }
    }
  };
  const walkS = (s: Stmt): void => {
    if (s.k === "expr") walkE(s.expr);
    if (s.k === "init") walkE(s.value);
    if (s.k === "if") {
      walkE(s.test);
      s.then.forEach(walkS);
      s.else.forEach(walkS);
    }
    if (s.k === "try") {
      s.block.forEach(walkS);
      s.handler.forEach(walkS);
    }
    if (s.k === "for") {
      if (s.init !== null) walkE(s.init);
      if (s.update !== null) walkE(s.update);
      s.body.forEach(walkS);
    }
    if (s.k === "while" || s.k === "do-while" || s.k === "labeled" || s.k === "func") s.body.forEach(walkS);
  };
  list.forEach(walkS);
  return n;
}

function text(list: readonly Stmt[]): string {
  return JSON.stringify(list);
}

/** match + rewrite + check on a whole function body; null when refused. */
async function clean(list: readonly Stmt[]): Promise<readonly Stmt[] | null> {
  const { match, rewrite, check } = await rung();
  const ctx = { functionIndex: 0, fnBody: list } as Any;
  const m = match(list, ctx);
  if (m === null) return null;
  const after = rewrite(m, ctx) as readonly Stmt[];
  const v = check(list, after, ctx) as { ok: boolean; reason?: string };
  assert.equal(v.ok, true, v.reason);
  return after;
}

// ---------------------------------------------------------------------------
// Liveness rules (spec 22 section 4.2).
// ---------------------------------------------------------------------------

test("try-clean: with no guard anywhere, every __pc store and the __pc = -1 frame go", async () => {
  const body: Stmt[] = [excFrame, pcFrame, pc(0), set(id("r0"), num(1)), tryStmt([pc(1), set(id("r0"), num(2))], "_exc0", [excCopy("_exc0"), pc(2), set(id("r1"), id("__exc"))]), pc(3), { k: "return", arg: id("r0") }];
  const after = await clean(body);
  assert.ok(after !== null);
  assert.equal(countStores(after, "__pc"), 0);
  assert.ok(!text(after).includes('"__pc"'), "no __pc reference of any kind survives");
  // The `__exc` copy is live (`r1 = __exc` is attributed to that handler).
  assert.equal(countStores(after, "__exc"), 1);
});

test("try-clean: a handler that reads __pc keeps every store in its try block", async () => {
  const inner: Stmt[] = [pc(1), set(id("r0"), num(2)), pc(2), set(id("r0"), num(3))];
  const body: Stmt[] = [excFrame, pcFrame, pc(0), tryStmt(inner, "_exc0", [guardOf(1, 1, "_exc0"), excCopy("_exc0"), pc(3), set(id("r0"), id("__exc"))]), pc(4)];
  const after = await clean(body);
  assert.ok(after !== null);
  // Kept: the two stores inside the guarded block. Deleted: 0, 3 and 4.
  assert.equal(countStores(after, "__pc"), 2);
  assert.ok(text(after).includes('"__pc"'), "the frame stays while a guard still reads __pc");
  const t = after.find((s) => s.k === "try") as Extract<Stmt, { k: "try" }>;
  assert.equal(countStores(t.block, "__pc"), 2);
  assert.equal(countStores(t.handler, "__pc"), 0);
});

test("try-clean: a store in an inner handler nested inside an outer guarded block stays (fixture 12 shape)", async () => {
  const innerTry = tryStmt([pc(0), set(id("r0"), num(1))], "_exc1", [excCopy("_exc1"), pc(2), set(id("r0"), id("__exc"))]);
  const body: Stmt[] = [excFrame, pcFrame, tryStmt([innerTry], "_exc0", [guardOf(0, 1, "_exc0"), excCopy("_exc0"), pc(3), { k: "return", arg: id("r0") }])];
  const after = await clean(body);
  assert.ok(after !== null);
  const outer = after.find((s) => s.k === "try") as Extract<Stmt, { k: "try" }>;
  // pc(0) and pc(2) are both inside the outer guarded block -> live.
  assert.equal(countStores(outer.block, "__pc"), 2);
  // pc(3) is in the outer handler, after the guard -> dead.
  assert.equal(countStores(outer.handler, "__pc"), 0);
});

test("try-clean: an __exc copy with no read anywhere goes, with the frame and the catch binding", async () => {
  const body: Stmt[] = [excFrame, tryStmt([set(id("r0"), num(1))], "_exc0", [excCopy("_exc0"), set(id("r0"), num(2))])];
  const after = await clean(body);
  assert.ok(after !== null);
  assert.ok(!text(after).includes('"__exc"'), "no __exc reference survives");
  const t = after.find((s) => s.k === "try") as Extract<Stmt, { k: "try" }>;
  assert.equal(t.param, null, "an unread catch binding becomes `catch { }`");
});

test("try-clean: an open __exc read outside the handler keeps every copy (fixture 16 v99 shape)", async () => {
  const body: Stmt[] = [excFrame, tryStmt([set(id("r0"), num(1))], "_exc0", [excCopy("_exc0")]), set(id("r12"), id("__exc"))];
  const after = await clean(body);
  if (after === null) return; // refusing the whole function is also correct here
  assert.equal(countStores(after, "__exc"), 1);
  assert.ok(text(after).includes('"__exc"'));
});

test("try-clean: an outer-handler __exc read AFTER a nested try keeps the nested copy (hunt12-1214, fixture 1110)", async () => {
  // catch (_exc0) { __exc = _exc0; r0 = __exc; try { .. } catch (_exc1) { __exc = _exc1; } r3 = __exc; }
  // The trailing read is the nested catch's Catch (HBC 84-96 layout); it reads _exc1, not _exc0.
  const inner = tryStmt([set(id("r1"), num(1))], "_exc1", [excCopy("_exc1")]);
  const body: Stmt[] = [excFrame, tryStmt([set(id("r0"), num(1))], "_exc0", [excCopy("_exc0"), set(id("r0"), id("__exc")), inner, set(id("r3"), id("__exc"))])];
  const after = await clean(body);
  if (after === null) return; // refusing the whole function is also correct
  assert.equal(countStores(after, "__exc"), 2, "the nested copy feeds the trailing read and must stay");
});

test("try-clean: an outer-handler __exc read only BEFORE a nested try still lets the nested copy go", async () => {
  const inner = tryStmt([set(id("r1"), num(1))], "_exc1", [excCopy("_exc1")]);
  const body: Stmt[] = [excFrame, tryStmt([set(id("r0"), num(1))], "_exc0", [excCopy("_exc0"), set(id("r0"), id("__exc")), inner, set(id("r3"), num(2))])];
  const after = await clean(body);
  assert.ok(after !== null);
  assert.equal(countStores(after, "__exc"), 1, "only the outer copy (read) survives");
});

test("try-clean: a nested try inside a loop in a handler that reads __exc keeps its copy", async () => {
  const inner = tryStmt([set(id("r1"), num(1))], "_exc1", [excCopy("_exc1")]);
  const loop: Stmt = { k: "while", label: null, test: id("r9"), body: [set(id("r0"), id("__exc")), inner] };
  const body: Stmt[] = [excFrame, tryStmt([set(id("r0"), num(1))], "_exc0", [excCopy("_exc0"), loop])];
  const after = await clean(body);
  if (after === null) return;
  assert.equal(countStores(after, "__exc"), 2, "the loop back edge carries the nested copy to the read");
});

test("try-clean: a guarded handler keeps its catch binding (the guard rethrows it)", async () => {
  const body: Stmt[] = [excFrame, pcFrame, tryStmt([pc(0), set(id("r0"), num(1))], "_exc0", [guardOf(0, 0, "_exc0"), excCopy("_exc0"), set(id("r0"), num(2))])];
  const after = await clean(body);
  assert.ok(after !== null);
  const t = after.find((s) => s.k === "try") as Extract<Stmt, { k: "try" }>;
  assert.equal(t.param, "_exc0");
});

// ---------------------------------------------------------------------------
// Refusals (spec 22 section 4.2).
// ---------------------------------------------------------------------------

test("try-clean: a __pc read that is not a handler guard refuses the whole function", async () => {
  const body: Stmt[] = [pcFrame, pc(0), set(id("r0"), id("__pc")), pc(1)];
  assert.equal(await clean(body), null);
});

test("try-clean: a guarded try whose block has no entry store deletes no __pc store (C4)", async () => {
  const body: Stmt[] = [excFrame, pcFrame, pc(0), tryStmt([set(id("r0"), num(1)), pc(1)], "_exc0", [guardOf(1, 1, "_exc0"), excCopy("_exc0")])];
  const after = await clean(body);
  const stores = after === null ? countStores(body, "__pc") : countStores(after, "__pc");
  assert.equal(stores, 2, "without an entry-dominating store, no __pc store may be deleted");
});

// pcclean-1130: 8 rn-template functions (344 stores) refused C4 only because
// the guarded try's block opened with a label (`try { L5: { __pc = 9; ...`).
// Entering `L: { ... }` runs its body's first statement first, so the store
// inside still dominates the try's entry.
test("try-clean: an entry store inside a leading labeled block satisfies C4 (pcclean-1130)", async () => {
  const labeled: Stmt = { k: "labeled", label: "L5", body: [pc(1), set(id("r0"), num(1)), pc(2)] };
  const body: Stmt[] = [excFrame, pcFrame, pc(0), tryStmt([labeled], "_exc0", [guardOf(1, 1, "_exc0"), excCopy("_exc0")]), pc(3)];
  const after = await clean(body);
  assert.ok(after !== null, "the function is cleaned");
  const top = after.filter((s) => s.k === "expr").length;
  assert.equal(top, 0, "the stores outside the guarded try go");
  assert.equal((after.find((s) => s.k === "try") as Any).block[0].body.length, 3, "the stores inside the guarded try stay");
  const emptyLabel: Stmt = { k: "labeled", label: "L5", body: [] };
  const refused = await clean([excFrame, pcFrame, pc(0), tryStmt([emptyLabel, pc(1)], "_exc0", [guardOf(1, 1, "_exc0"), excCopy("_exc0")])]);
  assert.equal(refused === null ? 2 : countStores(refused, "__pc"), 2, "an empty label does not dominate anything");
});

test("try-clean: a handler whose prologue is not `__exc = param` refuses the function (C3)", async () => {
  const body: Stmt[] = [excFrame, pcFrame, pc(0), tryStmt([pc(1)], "_exc0", [set(id("r0"), id("_exc0")), excCopy("_exc0")])];
  assert.equal(await clean(body), null);
});

test("try-clean: a __pc store captured by a nested function refuses the whole function (C1)", async () => {
  const nested: Stmt = { k: "func", name: "_fn1", params: [], body: [set(id("r0"), id("__pc"))] };
  const body: Stmt[] = [pcFrame, pc(0), nested, pc(1)];
  assert.equal(await clean(body), null);
});

test("try-clean: a lone __pc store in a for-header slot stays; one of two goes", async () => {
  const sole: Stmt = { k: "for", label: null, init: null, test: id("r1"), update: { k: "assign", target: id("__pc"), value: num(11) }, body: [] };
  const pair: Stmt = { k: "for", label: null, init: null, test: id("r1"), update: { k: "seq", exprs: [{ k: "assign", target: id("__pc"), value: num(11) }, { k: "assign", target: id("r1"), value: num(2) }] }, body: [] };
  const a = await clean([pcFrame, sole]);
  assert.equal(a === null ? 1 : countStores(a, "__pc"), 1, "a sole for-slot store is kept");
  const b = await clean([pcFrame, pair]);
  assert.ok(b !== null);
  assert.equal(countStores(b, "__pc"), 0);
});

test("try-clean: idempotence — a cleaned body matches nothing on the second run (PL-08)", async () => {
  const { match } = await rung();
  const body: Stmt[] = [excFrame, pcFrame, pc(0), tryStmt([pc(1)], "_exc0", [excCopy("_exc0")]), pc(2)];
  const after = await clean(body);
  assert.ok(after !== null);
  assert.equal(match(after, { functionIndex: 0, fnBody: after } as Any), null);
});

// ---------------------------------------------------------------------------
// Checker (spec 22 section 6.2) — it must reject a forged rewrite.
// ---------------------------------------------------------------------------

test("try-clean check: rejects deleting a store the guard can read", async () => {
  const { match, check } = await rung();
  const before: Stmt[] = [excFrame, pcFrame, tryStmt([pc(1), set(id("r0"), num(1))], "_exc0", [guardOf(1, 1, "_exc0"), excCopy("_exc0")])];
  const ctx = { functionIndex: 0, fnBody: before } as Any;
  const m = match(before, ctx);
  assert.ok(m !== null);
  // Forge: drop the live in-block store as well.
  const forged: Stmt[] = [excFrame, pcFrame, tryStmt([set(id("r0"), num(1))], "_exc0", [guardOf(1, 1, "_exc0"), excCopy("_exc0")])];
  assert.equal((check(before, forged, ctx) as { ok: boolean }).ok, false);
});

test("try-clean check: rejects an edit that is not a pure deletion (undo by re-insertion)", async () => {
  const { match, check } = await rung();
  const before: Stmt[] = [pcFrame, pc(0), set(id("r0"), num(1))];
  const ctx = { functionIndex: 0, fnBody: before } as Any;
  const m = match(before, ctx);
  assert.ok(m !== null);
  const forged: Stmt[] = [set(id("r0"), num(2))]; // deletions plus one smuggled change
  assert.equal((check(before, forged, ctx) as { ok: boolean }).ok, false);
});

test("try-clean registers in stage B between object-literal and the naming rungs (D23)", async () => {
  const { tryClean } = await rung();
  assert.equal(tryClean.stage, "B");
  assert.ok((ladderEntry(tryClean.name).after as string[]).includes("expr-rebuild"));
  for (const later of ["fn-naming", "reg-split", "var-naming"]) assert.ok((ladderEntry(tryClean.name).before as string[]).includes(later), `try-clean must run before ${later}`);
  const { REGISTRY } = (await import(["..", "..", "..", "src", "passes", "registry.ts"].join("/"))) as Any;
  const names = (REGISTRY as { name: string }[]).map((p) => p.name);
  assert.ok(names.includes("try-clean"));
  assert.ok(names.indexOf("try-clean") > names.indexOf("object-literal"));
});

// ---------------------------------------------------------------------------
// Fixture-level, rung-owned properties (CONSOLIDATION section B item 7).
// ---------------------------------------------------------------------------

const CONSTRUCTS = join(repoRoot(), "tests", "fixtures", "constructs");
const js = (fixture: string, version: string, skip: readonly string[] = []): string =>
  decompile(readFileSync(join(CONSTRUCTS, fixture, `${version}.hbc`)), { resolveV98Ambiguity: true, passes: skip.length > 0 ? { skip } : {} }).code;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;
const PC_STORE = /__pc = -?\d+/g;
const EXC_COPY = /__exc = _exc\d+;/g;
// Non-global twin: assert.match/doesNotMatch use RegExp.test, which advances
// lastIndex on a /g regex.
const PC_STORE1 = new RegExp(PC_STORE.source);

for (const version of ["v94", "v99"]) {
  test(`try-clean removes __pc stores and __exc copies across fixtures 12-16 at ${version}`, () => {
    let onTotal = 0;
    let offTotal = 0;
    for (const fixture of ["12-try-catch-finally-return", "13-try-finally-no-catch", "14-nested-try-catch", "15-catch-without-binding", "16-finally-with-break-continue"]) {
      // `finally-dedup` (spec 30, landed 2026-09-05) folds 12's `f2` and 13's
      // `cleanup` into a `try`/`finally` with no `catch` clause and so no
      // `__pc` scaffolding at all, which would make this rung's aggregate
      // property unobservable. Skipped on both sides so what is measured is
      // still `try-clean`'s own deletions (00-LADDER's known debt: a new rung
      // must not silently retire an older rung's test).
      // `try-tail` (2026-11-30) likewise hoists 13/14/16's over-reaching
      // tails, retiring the guards whose stores this rung exercises.
      const on = js(fixture, version, ["finally-dedup", "try-tail"]);
      const off = js(fixture, version, ["try-clean", "finally-dedup", "try-tail"]);
      const onPc = count(on, PC_STORE);
      const offPc = count(off, PC_STORE);
      onTotal += onPc;
      offTotal += offPc;
      // `<=`, not `<`, per-fixture: 12 and 15 are already
      // fully `__pc`-clean once `try-shape` alone runs — its two regions'
      // guards are both provably redundant, so `try-clean` has nothing left
      // to delete there (`--no-pass try-clean` is byte-identical for those
      // two). 13/14/16 keep a surviving, genuinely-needed guard, which is
      // where `try-clean`'s own deletions are exercised — the aggregate
      // assertion below is the strict, whole-set version of this bar.
      assert.ok(onPc <= offPc, `${fixture} ${version}: expected no more __pc stores (${onPc} vs ${offPc})`);
      assert.ok(count(on, EXC_COPY) <= count(off, EXC_COPY));
      // Never deletes a `try`, a `catch` body or a `throw`.
      assert.equal(count(on, /\} catch/g), count(off, /\} catch/g), `${fixture} ${version}: catch clauses must survive`);
      assert.equal(count(on, /\bthrow /g), count(off, /\bthrow /g), `${fixture} ${version}: throws must survive`);
    }
    assert.ok(onTotal < offTotal, `${version}: expected strictly fewer __pc stores across 12-16 in aggregate (${onTotal} vs ${offTotal})`);
  });

  test(`try-clean leaves no __pc or __exc in 15-catch-without-binding's tryParse at ${version}`, () => {
    const on = js("15-catch-without-binding", version);
    const fn = on.slice(on.indexOf(String.raw`"tryParse"`), on.indexOf("function unreliable"));
    assert.doesNotMatch(fn, PC_STORE1);
    assert.doesNotMatch(fn, /__exc/);
  });

  test(`try-clean keeps every store a surviving guard can read at ${version}`, () => {
    for (const fixture of ["12-try-catch-finally-return", "13-try-finally-no-catch", "14-nested-try-catch", "16-finally-with-break-continue"]) {
      const on = js(fixture, version);
      // Wherever a guard survives, the frame and at least one store survive
      // with it: a guard reading a `__pc` nothing writes would be a bug.
      if (/if \(!\(__pc >=/.test(on)) {
        assert.match(on, /let __pc = -1;/, `${fixture} ${version}: a surviving guard needs its frame`);
        assert.ok(count(on, PC_STORE) > 1, `${fixture} ${version}: a surviving guard needs its stores`);
      }
    }
  });
}

// Baseline facts (spec 22 section 2) — these run *now* and must keep passing
// after the rungs land, because `--passes=none` is byte-identical (PL-05).
for (const version of ["v94", "v99"]) {
  test(`baseline (passes=none) prints the __pc/__exc scaffolding at ${version}`, () => {
    const base = decompile(readFileSync(join(CONSTRUCTS, "15-catch-without-binding", `${version}.hbc`)), { resolveV98Ambiguity: true, passes: { none: true } }).code;
    assert.match(base, /let __pc = -1;/);
    assert.match(base, /if \(!\(__pc >= \d+ && __pc <= \d+\)\)/);
    assert.match(base, /__exc = _exc\d+;/);
    assert.ok(count(base, PC_STORE) >= 3, "the baseline stores __pc at every block head");
  });
}
