// critique-stmtshape-1213 item 6: `walk` and `mapStmts` run on every pass
// site. They keep main's hand-written per-kind switches (locked to the
// stmt-shape table by stmt-shape-conformance.test.ts) because dispatching
// through the table cost about 1.3x/1.4x on this tree. This pins their
// per-statement cost against an inline-switch reference walker over the same
// synthetic tree (CPU time, best of 5, load-gated and skipped -- never failed
// -- on a busy box, as pipeline-speed P-1). The bounds are a regression
// tripwire for a gross slowdown (an allocating or quadratic walk), not a
// claim of parity. Historical table-dispatch numbers (Mac, 5.76M statements):
// walk 157 ms (switch) vs 209 ms (table); mapStmts 186 vs 260 ms.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Stmt } from "../../../src/emit/ast.ts";
import { mapStmts, walk } from "../../../src/passes/ast.ts";
import { cpuMs, tooBusyForTiming, withPerfLock } from "../../support/tiers.ts";

let n = 0;
const x = () => ({ k: "ident", name: `x${n++}` }) as const;
const leaf = (): Stmt => (n % 3 === 0 ? { k: "expr", expr: x() } : n % 3 === 1 ? { k: "break", label: null } : { k: "comment", text: `c${n++}` });
function tree(d: number): Stmt[] {
  const out: Stmt[] = [];
  for (let i = 0; i < 6; i++) {
    n++;
    if (d === 0) out.push(leaf());
    else if (i % 4 === 0) out.push({ k: "if", test: x(), then: tree(d - 1), else: tree(d - 1) });
    else if (i % 4 === 1) out.push({ k: "while", label: null, test: x(), body: tree(d - 1) });
    else if (i % 4 === 2) out.push({ k: "try", block: tree(d - 1), handler: [], param: null } as unknown as Stmt);
    else out.push(leaf());
  }
  return out;
}

/** Reference: the pre-module inline switch, statement lists only. */
function refWalk(list: readonly Stmt[], f: (s: Stmt) => void): void {
  for (const s of list) {
    f(s);
    switch (s.k) {
      case "if": refWalk(s.then, f); refWalk(s.else, f); break;
      case "while": refWalk(s.body, f); break;
      case "try": refWalk(s.block, f); refWalk(s.handler, f); break;
      default: break;
    }
  }
}

const best = (f: () => void): number => Math.min(...Array.from({ length: 5 }, () => cpuMs(f)));

test("stmt-shape perf: walk / mapStmts stay within a small factor of an inline switch walk (critique-stmtshape-1213)", { skip: tooBusyForTiming() }, (t) => {
  const T = tree(6);
  let seen = 0;
  refWalk(T, () => void seen++);
  const noop = (): void => {};
  withPerfLock(() => {
    for (let i = 0; i < 2; i++) (refWalk(T, noop), walk(T, { stmt: noop }), mapStmts(T, (s) => s));
    const ref = best(() => refWalk(T, noop));
    const w = best(() => walk(T, { stmt: noop }));
    const m = best(() => mapStmts(T, (s) => s));
    t.diagnostic(`stmts ${seen}; ref ${ref.toFixed(1)} ms, walk ${w.toFixed(1)} ms, mapStmts ${m.toFixed(1)} ms`);
    assert.ok(w < ref * 8 + 20, `walk ${w.toFixed(1)} ms vs reference ${ref.toFixed(1)} ms`);
    assert.ok(m < ref * 12 + 20, `mapStmts ${m.toFixed(1)} ms vs reference ${ref.toFixed(1)} ms`);
  }, t);
  assert.equal(mapStmts(T, (s) => s), T, "the unchanged path returns the input list itself");
});
