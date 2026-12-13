// fixcap-1214 — reg-split's loop fixpoint (src/passes/reg-split/match.ts,
// FIXPOINT_CAP): convergence is checked, an unconverged frame refuses every
// split, and the proven two-pass bound holds on generated deep loop nests.
// Pure hand-built ASTs: no Hermes VM, no hermesc.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { analyzeFrame } from "../../../src/passes/reg-split/match.ts";

const assign = (target: string, value: Expr): Expr => ({ k: "assign", target: id(target), value });
const set = (name: string, value: Expr): Stmt => ({ k: "expr", expr: assign(name, value) });
const use = (...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id("print"), args } });
// A nested `(r = e)` inside a seq is a weak (conditional) def (§4.2).
const weak = (target: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "call", callee: id("print"), args: [{ k: "seq", exprs: [assign(target, value), lit("0")] }] } });
const decl = (names: readonly string[]): Stmt => ({ k: "decl", kind: "let", names });

test("cap path refuses: a frame whose loop fixpoint runs out of passes yields no split at all", () => {
  // r0 is reused straight-line (two webs) and r1 is a loop-carried value.
  const body: readonly Stmt[] = [
    decl(["r0", "r1"]),
    set("r0", lit("1")),
    use(id("r0")),
    set("r0", lit("2")),
    use(id("r0")),
    { k: "while", label: null, test: id("r1"), body: [set("r1", lit("3")), use(id("r1"))] },
  ];
  const normal = analyzeFrame(body);
  assert.ok(normal !== null && normal.splits.some((s) => s.reg === "r0"), "sanity: r0 splits when the fixpoint converges");
  const stats = { maxPasses: 0, capped: false };
  // One pass can never observe two equal iterations, so the cap is hit.
  assert.equal(analyzeFrame(body, { fixpointCap: 1, stats }), null, "an unconverged fixpoint must refuse every split in the frame");
  assert.equal(stats.capped, true);
});

// Deterministic PRNG (mulberry32) so failures reproduce.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const REGS = ["r0", "r1", "r2"];

function genList(r: () => number, depth: number, inLoop: boolean, labels: readonly string[], len: number): Stmt[] {
  const out: Stmt[] = [];
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  for (let i = 0; i < len; i++) {
    const roll = r();
    const reg = pick(REGS);
    if (depth > 0 && roll < 0.3) {
      const label = `L${depth}_${i}`;
      const inner = genList(r, depth - 1, true, [...labels, label], 2 + Math.floor(r() * 4));
      const kind = pick(["while", "do-while", "for"] as const);
      if (kind === "while") out.push({ k: "while", label, test: id(pick(REGS)), body: inner });
      else if (kind === "do-while") out.push({ k: "do-while", label, test: id(pick(REGS)), body: inner });
      else out.push({ k: "for", label, init: null, test: id(pick(REGS)), update: assign(reg, lit("1")), body: inner });
    } else if (depth > 0 && roll < 0.4) {
      out.push({ k: "if", test: id(pick(REGS)), then: genList(r, depth - 1, inLoop, labels, 1 + Math.floor(r() * 3)), else: genList(r, depth - 1, inLoop, labels, Math.floor(r() * 3)) });
    } else if (depth > 0 && roll < 0.47) {
      out.push({ k: "try", block: genList(r, depth - 1, inLoop, labels, 1 + Math.floor(r() * 3)), param: "e", handler: genList(r, depth - 1, inLoop, labels, 1 + Math.floor(r() * 2)) });
    } else if (inLoop && roll < 0.53) {
      // Guarded jump to some enclosing loop (labelled or innermost).
      const label = r() < 0.5 ? null : pick(labels);
      out.push({ k: "if", test: id(pick(REGS)), then: [{ k: r() < 0.5 ? "break" : "continue", label }], else: [] });
    } else if (roll < 0.7) {
      out.push(set(reg, lit(String(i))));
    } else if (roll < 0.8) {
      out.push(weak(reg, lit(String(i))));
    } else {
      out.push(use(id(reg)));
    }
  }
  return out;
}

test("bound: on 400 generated deep loop nests (try, break/continue, weak defs) every loop converges within 2 passes and a cap of 2 gives the same result", () => {
  let worst = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const r = rng(seed);
    const body: Stmt[] = [decl(REGS), ...genList(r, 6, false, [], 4 + Math.floor(r() * 4))];
    const stats = { maxPasses: 0, capped: false };
    const full = analyzeFrame(body, { stats });
    assert.equal(stats.capped, false, `seed ${seed}: cap reached`);
    assert.ok(stats.maxPasses <= 2, `seed ${seed}: a loop took ${stats.maxPasses} passes (proof in FIXPOINT_CAP's doc says <= 2)`);
    worst = Math.max(worst, stats.maxPasses);
    assert.deepEqual(analyzeFrame(body, { fixpointCap: 2 }), full, `seed ${seed}: cap 2 must give the converged result`);
  }
  assert.equal(worst, 2, "the generator must actually exercise loops");
});
