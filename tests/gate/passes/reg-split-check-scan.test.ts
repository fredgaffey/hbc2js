// docs/PERF-TESTS.md (F4a, p1-perf-plan): reg-split's checker indexes the
// before-body's def/use occurrences ONCE per check (one grouping pass into a
// per-register map), not once per split register over every occurrence.
// Counted, load-immune: occurrence visits must be O(N), not O(R x N).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { check, checkScanStats, enumerate, groupOccurrences } from "../../../src/passes/reg-split/check.ts";
import type { Occ } from "../../../src/passes/reg-split/check.ts";
import { match } from "../../../src/passes/reg-split/match.ts";
import { rewrite } from "../../../src/passes/reg-split/rewrite.ts";
import type { PassContext } from "../../../src/passes/types.ts";

const set = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const printCall = (...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id("print"), args } });
const declStmt = (names: readonly string[]): Stmt => ({ k: "decl", kind: "let", names });

function ctxFor(fnBody: readonly Stmt[]): PassContext {
  return {
    analysis: null as unknown as PassContext["analysis"],
    functionIndex: 0,
    cfg: {} as PassContext["cfg"],
    hbcVersion: 94,
    layoutClass: "hbc94" as PassContext["layoutClass"],
    applied: [],
    diagnostic: () => {},
    fnBody,
  };
}

test("F4a counted: check on R=200 split registers x 4 occurrences visits O(occurrences) entries, not R x occurrences", () => {
  const R = 200;
  const regs = Array.from({ length: R }, (_, i) => `r${i}`);
  const body: Stmt[] = [declStmt(regs)];
  for (const r of regs) body.push(set(r, lit("1")), printCall(id(r)), set(r, lit("2")), printCall(id(r)));
  const ctx = ctxFor(body);
  const m = match(body, ctx);
  assert.ok(m !== null);
  assert.equal(m.data.splits.length, R);
  const after = rewrite(m);
  const N = 4 * R;
  checkScanStats.occVisits = 0;
  assert.deepEqual(check(body, after, ctx), { ok: true });
  const visits = checkScanStats.occVisits;
  // Old per-register scan: R x N = 160000. Grouped: exactly N.
  assert.ok(visits <= 2 * N, `occurrence visits ${visits} > 2 x ${N} (R x N would be ${R * N})`);
});

// Test-only reference: the pre-F4a per-register scan, verbatim in shape (one
// full pass over every occurrence per register).
function referenceScan(occs: readonly Occ[], reg: string): { def: Map<number, number[]>; use: Map<number, number[]> } {
  const def = new Map<number, number[]>();
  const use = new Map<number, number[]>();
  for (let i = 0; i < occs.length; i++) {
    const o = occs[i]!;
    if (o.reg !== reg) continue;
    const m = o.kind === "def" ? def : use;
    let arr = m.get(o.stmtIdx);
    if (arr === undefined) m.set(o.stmtIdx, (arr = []));
    arr.push(i);
  }
  return { def, use };
}

// Verdict sequence of the pre-F4a checker on the 300 seeded bodies below
// (computed against main 9f0e777a's check.ts).
const PRE_F4A_DIGEST = "248:99a71be52804c84a:ok=211,coarse-reach-crosses-split=37";
function verdictDigest(vs: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const v of vs) counts.set(v, (counts.get(v) ?? 0) + 1);
  return `${vs.length}:${createHash("sha256").update(vs.join("\n")).digest("hex").slice(0, 16)}:${[...counts].map(([k, c]) => `${k}=${c}`).join(",")}`;
}

function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

function randomBody(rand: () => number, regCount: number): Stmt[] {
  const regs = Array.from({ length: regCount }, (_, i) => `r${i}`);
  const pick = (): string => regs[Math.floor(rand() * regs.length)]!;
  const expr = (): Expr => (rand() < 0.5 ? lit(String(Math.floor(rand() * 9))) : { k: "bin", op: "+", left: id(pick()), right: lit("1") });
  const list = (depth: number, len: number): Stmt[] => {
    const out: Stmt[] = [];
    for (let i = 0; i < len; i++) {
      const c = rand();
      if (depth < 2 && c < 0.12) out.push({ k: "if", test: id(pick()), then: list(depth + 1, 2), else: rand() < 0.5 ? list(depth + 1, 2) : [] });
      else if (depth < 2 && c < 0.2) out.push({ k: "while", label: null, test: { k: "bin", op: "<", left: id(pick()), right: lit("3") }, body: list(depth + 1, 2) } as Stmt);
      else if (depth < 2 && c < 0.26) out.push({ k: "try", block: list(depth + 1, 2), param: "e", handler: list(depth + 1, 1) } as Stmt);
      else if (c < 0.6) out.push(set(pick(), expr()));
      else out.push(printCall(id(pick()), id(pick())));
    }
    return out;
  };
  return [declStmt(regs), ...list(0, 6 + Math.floor(rand() * 20))];
}

test("F4a differential: groupOccurrences equals the old per-register scan (keys, order, positions) on 300 varied bodies; check verdict unchanged", () => {
  const rand = rng(0x1214);
  let matched = 0;
  const verdicts: string[] = [];
  for (let n = 0; n < 300; n++) {
    const body = randomBody(rand, 1 + Math.floor(rand() * 6));
    const occs = enumerate(body);
    const allRegs = new Set(occs.map((o) => o.reg));
    allRegs.add("r99"); // a register with no occurrence
    const grouped = groupOccurrences(occs, allRegs);
    for (const reg of allRegs) {
      const ref = referenceScan(occs, reg);
      const got = grouped.get(reg) ?? { def: new Map(), use: new Map() };
      assert.deepEqual([...got.def.entries()], [...ref.def.entries()], `def index differs for ${reg} (body ${n})`);
      assert.deepEqual([...got.use.entries()], [...ref.use.entries()], `use index differs for ${reg} (body ${n})`);
    }
    // The grouped index is the only input that changed in `check`, so equal
    // indexes mean equal verdicts. Also pin the verdict sequence itself: the
    // string below was produced by the pre-F4a `check` (main 9f0e777a) on
    // these same 300 seeded bodies.
    const ctx = ctxFor(body);
    const m = match(body, ctx);
    if (m !== null) {
      matched++;
      const v = check(body, rewrite(m), ctx);
      verdicts.push(v.ok ? "ok" : (v.reason ?? "?"));
    }
  }
  assert.ok(matched >= 20, `only ${matched} bodies produced a split; generator too weak`);
  assert.equal(verdictDigest(verdicts), PRE_F4A_DIGEST);
});
