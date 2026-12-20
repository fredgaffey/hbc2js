// Landing LV1 of the liveness plan: the liveness module (src/passes/liveness.ts,
// re-exported from src/passes/ast.ts) and its sentinels. (a) an edge-case
// table, one row per November liveaudit shape; (b) a corpus differential:
// the module's answers equal the frozen pre-item-2 formulas' on every stage-B body of the
// construct corpus at v99; (e) no exported query takes an options/edge-subset
// parameter (B's safety typing). The ratchet (d) is liveness-ratchet.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { Stmt } from "../../../src/emit/ast.ts";
import {
  edit,
  exceptionLiveRegisters,
  isRegisterName,
  liveAfter,
  regDeadAfter,
  regDeadAfterTail,
  registerUses,
  regThrowLive,
  stmtLists,
  storeLiveAfter,
  uses,
} from "../../../src/passes/ast.ts";
import { LivenessUnknownList, livenessFramedQueries, livenessStrayQueries, resetLivenessStrayQueries, setLivenessFrame, setLivenessStrict } from "../../../src/passes/liveness.ts";
import { jsToStmts } from "../../support/js-to-stmts.ts";
import { livenessCorpus } from "../../support/liveness-corpus.ts";
import { legacyExceptionLiveRegisters, legacyStoreLiveAfter } from "../../support/liveness-legacy.ts";
import { repoRoot } from "../../support/paths.ts";

/** The list and index of the site store `r1 = 777;`. */
function site(body: readonly Stmt[]): { list: readonly Stmt[]; i: number } {
  for (const list of stmtLists(body, { sameFrame: true })) {
    const i = list.findIndex((s) => s.k === "expr" && s.expr.k === "assign" && s.expr.value.k === "lit" && s.expr.value.text === "777");
    if (i >= 0) return { list, i };
  }
  throw new Error("no site store r1 = 777");
}

/** `return function () {...}` as a generator/async resume closure. */
function sameFrame(src: string): Stmt[] {
  return jsToStmts(src).map((s) => (s.k === "return" && s.arg !== null && s.arg.k === "func" ? { ...s, arg: { ...s.arg, sameFrame: true as const } } : s));
}

// One row per Nov liveaudit rule. `dead`: the truth for the value r1 holds
// just after the site store.
const TABLE: readonly { readonly name: string; readonly body: () => Stmt[]; readonly dead: boolean; readonly todo?: string }[] = [
  { name: "sanity: sure overwrite kills", body: () => jsToStmts("r1 = 777; r1 = 2; return r1;"), dead: true },
  { name: "sanity: never read", body: () => jsToStmts("r1 = 777; return 0;"), dead: true },
  { name: "conditional overwrite (rest of list)", body: () => jsToStmts("r1 = 777; if (r2) { r1 = 2; } return r1;"), dead: false },
  { name: "zero-trip loop overwrite", body: () => jsToStmts("r1 = 777; while (r2) { r1 = 2; } return r1;"), dead: false },
  { name: "try throws before the overwrite (exception edge)", body: () => jsToStmts("try { r1 = 777; f(); r1 = 2; } catch (e) { g(r1); }"), dead: false },
  { name: "switch case overwrite", body: () => jsToStmts("r1 = 777; switch (r2) { case 1: r1 = 2; break; default: } return r1;"), dead: false },
  { name: "continuation past nested list (#37634)", body: () => jsToStmts("if (r2) { r1 = 777; } return r1;"), dead: false },
  { name: "loop re-entry", body: () => jsToStmts("while (r2) { g(r1); r1 = 777; }"), dead: false },
  { name: "sameFrame resume re-entry", body: () => sameFrame("return function () { g(r1); r1 = 777; };"), dead: false },
  { name: "labeled break past a kill", body: () => jsToStmts("L: { r1 = 777; if (r2) break L; r1 = 2; } return r1;"), dead: false },
  { name: "finalizer read", body: () => jsToStmts("try { r1 = 777; } finally { g(r1); }"), dead: false },
  { name: "handler continuation (fixture 690)", body: () => jsToStmts("try { f(); } catch (e) { r1 = 777; } return r1;"), dead: false },
  { name: "catch breaks out before its store (fixture 980)", body: () => jsToStmts("while (r2) { try { r1 = 777; f(); r1 = 2; } catch (e) { if (r3) break; r1 = 3; } } return r1;"), dead: false },
  { name: "nested function's r1 is another frame", body: () => jsToStmts("r1 = 777; r4 = function () { return r1; }; r1 = 2; return r1;"), dead: true },
];

for (const row of TABLE) {
  test(`liveness edge table: ${row.name}`, row.todo !== undefined ? { todo: row.todo } : {}, () => {
    const body = row.body();
    const { list, i } = site(body);
    setLivenessStrict(true);
    try {
      assert.equal(regDeadAfter(body, list, i, "r1"), row.dead, "module");
      assert.equal(!storeLiveAfter(body, list, i, "r1"), row.dead, "legacy");
      assert.equal(!liveAfter(body, list, i).has("r1"), row.dead, "liveAfter");
      assert.equal(regDeadAfterTail(body, list, list.slice(i + 1), "r1"), row.dead, "tail form");
    } finally {
      setLivenessStrict(false);
    }
  });
}

test("liveness: an unknown list (a slice copy) counts as a stray query, and throws in strict mode (BUGS L1)", () => {
  const body = jsToStmts("if (r2) { r1 = 777; } return r1;");
  const { list, i } = site(body);
  const copy = list.slice();
  resetLivenessStrayQueries();
  // Legacy-compatible answer in LV1 (no continuation for an unknown list), counted.
  assert.equal(regDeadAfter(body, copy, i, "r1"), !storeLiveAfter(body, copy, i, "r1"));
  assert.equal(livenessStrayQueries(), 1);
  assert.equal(regDeadAfter(body, list, i, "r1"), false);
  assert.equal(livenessStrayQueries(), 1, "a known list is not stray");
  setLivenessStrict(true);
  try {
    assert.throws(() => regDeadAfter(body, copy, i, "r1"), LivenessUnknownList);
  } finally {
    setLivenessStrict(false);
    resetLivenessStrayQueries();
  }
});

// prelanding-liveness 3d: `edit`'s `deleted` keys are statements of `fnBody`'s
// frame. A key that is not (a structural copy, a statement of an older
// snapshot) is skipped by deletedStoreLive/exceptionLiveDeletion, i.e. "no
// violation": the checker-side twin of L1. Counted like an unknown list;
// strict mode throws. The answer outside strict mode is unchanged.
test("liveness edit: a deleted-map key not in fnBody's frame counts as a stray query, and throws in strict mode", () => {
  const body = jsToStmts("try { r1 = 777; f(); r1 = 2; } catch (e) { g(r1); }");
  const { list, i } = site(body);
  const stale = new Map([[structuredClone(list[i]!), "r1"]]);
  resetLivenessStrayQueries();
  try {
    assert.deepEqual(edit(body, body, body, new Map([[list[i]!, "r1"]])).map((v) => v.kind), ["store-live", "throw-live-deletion"]);
    assert.equal(livenessStrayQueries(), 0, "a key of the frame is not stray");
    assert.deepEqual(edit(body, body, body, stale), [], "legacy answer for a stale key: no violation (unchanged)");
    assert.equal(livenessStrayQueries(), 0, "outside strict mode the key check does no work (livefix F4)");
    setLivenessStrict(true);
    assert.throws(() => edit(body, body, body, stale), LivenessUnknownList);
  } finally {
    setLivenessStrict(false);
    resetLivenessStrayQueries();
  }
});

// prelanding-liveness 3c: inside the driver (setLivenessFrame), strict mode
// also requires `fnBody` to be the frame root or a nested function's body: a
// stale snapshot or a same-frame sub-list passed as "fnBody" is stray even
// when `list` is reachable from it.
test("liveness frame root: a stale snapshot or a sub-list as fnBody is stray in strict mode; a nested function body is not", () => {
  const body = jsToStmts("if (r2) { r1 = 777; g(function () { r3 = 1; return r3; }); } return r1;");
  const { list, i } = site(body);
  const stale = jsToStmts("if (r2) { r1 = 777; } return r1;");
  const nested = list.flatMap((s) => (s.k === "expr" && s.expr.k === "call" ? s.expr.args : [])).find((a) => a.k === "func");
  assert.ok(nested !== undefined && nested.k === "func");
  resetLivenessStrayQueries();
  setLivenessStrict(true);
  const prev = setLivenessFrame(body);
  try {
    assert.equal(regDeadAfter(body, list, i, "r1"), false);
    assert.equal(regDeadAfter(nested.body, nested.body, 0, "r3"), false, "a nested function's body is a frame root");
    assert.throws(() => regDeadAfter(list, list, i, "r1"), LivenessUnknownList, "a same-frame sub-list as fnBody");
    // A separate array is a function body of its own (livefix F2): a stale snapshot is no longer told apart.
    assert.equal(regDeadAfter(stale, site(stale).list, i, "r1"), false, "a separate body is its own frame");
    assert.equal(livenessFramedQueries(), 4);
    setLivenessFrame(null);
    assert.equal(regDeadAfter(list, list, i, "r1"), true, "outside the driver there is no root check (legacy answer)");
  } finally {
    setLivenessFrame(prev);
    setLivenessStrict(false);
    resetLivenessStrayQueries();
  }
});

// critique-liveness 4: ~10 rung sites ask only the exception edge
// (`exceptionLiveRegisters(fnBody, list).has(reg)`) and prove the normal path
// themselves. regThrowLive is that question, byte-identical, so those sites
// can migrate without moving goldens; it is "live" polarity, never a proof.
test("liveness regThrowLive: the exception-edge-only query, equal to exceptionLiveRegisters(...).has", () => {
  const tryBody = jsToStmts("try { r1 = 777; f(); r1 = 2; } catch (e) { g(r1); }");
  const t = site(tryBody);
  assert.equal(regThrowLive(tryBody, t.list, "r1"), true);
  assert.equal(regDeadAfter(tryBody, t.list, t.i, "r1"), false);
  // Normal-path live, exception-edge dead: regThrowLive says false (the
  // caller's own normal-path proof is what rejects it).
  const plain = jsToStmts("r1 = 777; return r1;");
  const p = site(plain);
  assert.equal(regThrowLive(plain, p.list, "r1"), false);
  assert.equal(regDeadAfter(plain, p.list, p.i, "r1"), false);
  for (const [body, list] of [[tryBody, t.list], [plain, p.list]] as const) {
    assert.equal(regThrowLive(body, list, "r1"), exceptionLiveRegisters(body, list).has("r1"));
  }
});

test("liveness edit: tagged violations, one per legacy checker", () => {
  // exposed: deleting the sure def `r1 = 777` exposes the read to an older r1.
  const before = jsToStmts("r1 = 777; return r1;");
  const after = before.slice(1);
  assert.deepEqual(edit(before, before, after), [{ kind: "exposed", reg: "r1" }]);
  assert.deepEqual(edit(before, before, before), []);
  // store-live / throw-live-deletion / throw-live-drop: the try store a handler reads.
  const body = jsToStmts("try { r1 = 777; f(); r1 = 2; } catch (e) { g(r1); }");
  const { list, i } = site(body);
  const deleted = new Map([[list[i]!, "r1"]]);
  const kinds = edit(body, list, [...list.slice(0, i), ...list.slice(i + 1)], deleted).map((v) => `${v.kind}:${v.reg}`);
  assert.deepEqual(kinds, ["throw-live-drop:r1", "store-live:r1", "throw-live-deletion:r1"]);
  assert.deepEqual(uses(list, "r1"), { reads: 0, writes: 2, nested: 0 });
  assert.deepEqual(uses(list, "r9"), { reads: 0, writes: 0, nested: 0 });
});

test("liveness module: no exported query takes an options bag or an edge subset (safety typing)", () => {
  const src = readFileSync(join(repoRoot(), "src/passes/liveness.ts"), "utf8");
  const sf = ts.createSourceFile("liveness.ts", src, ts.ScriptTarget.Latest, true);
  const bad: string[] = [];
  let exported = 0;
  for (const st of sf.statements) {
    if (!ts.isFunctionDeclaration(st) || !st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    exported++;
    for (const p of st.parameters) {
      const name = p.name.getText(sf);
      const type = p.type?.getText(sf) ?? "";
      if (/opt|edge|mode|kind/i.test(name) || (p.type !== undefined && ts.isTypeLiteralNode(p.type)) || /Options|Edges/.test(type)) bad.push(`${st.name?.text}(${name}: ${type})`);
    }
  }
  assert.ok(exported >= 6, `found ${exported} exported functions`);
  assert.deepEqual(bad, []);
  // The dead brand has exactly one constructor.
  assert.equal(src.match(/as DeadProof/g)?.length, 1);
});

// critique-liveness 3 / 5.1: the all-edges rule (rest of list ++
// continuation through liveOnEntry, plus the exception edge) has ONE copy,
// ast-defuse.ts's liveAfterTail. liveness.ts and storeLiveAfter call it; nothing
// else composes continuationAfter into liveOnEntry by hand.
test("liveness module: one copy of the all-edges rule (liveAfterTail)", () => {
  const live = readFileSync(join(repoRoot(), "src/passes/liveness.ts"), "utf8").replace(/\/\/.*$|^\s*\*.*$|\/\*\*.*$/gm, "");
  for (const f of ["liveOnEntry(", "continuationAfter(", "storeLiveAfter("]) assert.ok(!live.includes(f), `liveness.ts calls ${f}...) itself: use liveAfterTail`);
  assert.equal(live.split("exceptionLiveRegisters(").length - 1, 1, "exceptionLiveRegisters is called only by regThrowLive (the exception-edge-only query)");
  assert.ok(live.includes("liveAfterTail("), "liveness.ts must answer through liveAfterTail");
  const walk = readFileSync(join(repoRoot(), "src/passes/ast-defuse.ts"), "utf8");
  assert.equal(walk.match(/liveOnEntry\(\[\.\.\.\w+(?:\.slice\([^)]*\))?, \.\.\.continuationAfter\(/g)?.length, 1, "the rest-of-list ++ continuation composition appears once, in liveAfterTail");
  const body = walk.slice(walk.indexOf("export function storeLiveAfter("));
  assert.match(body.slice(0, body.indexOf("\n}")), /return liveAfterTail\(fnBody, list, list\.slice\(i \+ 1\)\)\.has\(reg\);/);
});

test("liveness differential: module answers equal the frozen pre-item-2 formulas on every construct-corpus stage-B body (v99)", () => {
  const t0 = performance.now();
  const corpus = livenessCorpus(99);
  let queries = 0;
  const mismatches: string[] = [];
  resetLivenessStrayQueries();
  setLivenessStrict(true);
  try {
    for (const { fixture, functionIndex, body } of corpus) {
      for (const list of stmtLists(body, { sameFrame: true })) {
        for (let i = 0; i < list.length; i++) {
          const written = [...registerUses([list[i]!])].filter(([r, u]) => u.writes > 0 && isRegisterName(r)).map(([r]) => r);
          if (written.length === 0) continue;
          const set = liveAfter(body, list, i);
          for (const r of written) {
            queries++;
            // Oracle: the FROZEN pre-item-2 formulas (tests/support/liveness-legacy.ts),
            // not storeLiveAfter, which now calls the same liveAfterTail (finding 1).
            const legacy = !legacyStoreLiveAfter(body, list, i, r);
            const dead = regDeadAfter(body, list, i, r);
            const throwLive = legacyExceptionLiveRegisters(body, list).has(r);
            if (dead !== legacy || !storeLiveAfter(body, list, i, r) !== legacy || set.has(r) === dead || regDeadAfterTail(body, list, list.slice(i + 1), r) !== dead || regThrowLive(body, list, r) !== throwLive || exceptionLiveRegisters(body, list).has(r) !== throwLive) {
              mismatches.push(`${fixture} fn#${functionIndex} ${r}@${i}: module=${dead} legacy=${legacy} throwLive=${regThrowLive(body, list, r)} legacyThrowLive=${throwLive}`);
            }
          }
        }
        if (edit(body, list, list).length !== 0) mismatches.push(`${fixture} fn#${functionIndex}: edit(l, l) not empty`);
      }
    }
  } finally {
    setLivenessStrict(false);
  }
  const ms = Math.round(performance.now() - t0);
  console.log(`liveness differential: ${corpus.length} bodies, ${queries} queries, ${ms} ms`);
  assert.ok(corpus.length > 500, `corpus too small: ${corpus.length}`);
  assert.equal(livenessStrayQueries(), 0);
  assert.deepEqual(mismatches.slice(0, 10), []);
});
