// The pass pipeline was ~250x slower than the
// baseline on a large bundle (`decompile` of rn-template: 726 ms with passes
// off, >180 s with them on). Root cause: `fn-naming` renamed one `_fnN` per
// driver iteration and re-classified every candidate — each with whole-body
// walks — after every splice, O(K²·B) per function (fn#0 of rn-template has
// K=439 module factories over a 6 MB body). Secondary terms: `expr-rebuild`'s
// whole-body `identUses` per candidate per iteration, `label-clean`'s
// whole-tree `hasGeneratorDispatch` per node per iteration, and both stage-B
// checkers' `JSON.stringify` of every prefix statement per check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { timeScale, loadTag, tooBusyForTiming, withPerfLock, cpuMs } from "../../support/tiers.ts";
import { decompile } from "../../../src/decompile.ts";
import type { Stmt } from "../../../src/emit/ast.ts";
import { resetWorkCounters, snapshotWorkCounters } from "../../../src/util/work-counters.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { applyAstPasses } from "../../../src/passes/ast.ts";
import { fnNaming } from "../../../src/passes/fn-naming/index.ts";
import { match } from "../../../src/passes/fn-naming/match.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import type { ModuleView } from "../../../src/passes/tree.ts";
import type { Pass, PassContext } from "../../../src/passes/types.ts";

// ---------------------------------------------------------------------------
// fn-naming: one match carries every rename (the P-1 root cause).
// ---------------------------------------------------------------------------

function fakeModule(names: readonly string[]): ModuleView {
  return {
    functionCount: names.length,
    functionName: (index: number): string => names[index] ?? "",
    isGlobalFunction: (index: number): boolean => index === 0,
    envSlotAccesses: (): readonly { readonly functionIndex: number; readonly offset: number }[] => [],
    depsVerdict: (): null => null,
  };
}

function baseCtx(module: ModuleView): Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> {
  return {
    analysis: null as unknown as PassContext["analysis"],
    functionIndex: 0,
    cfg: {} as PassContext["cfg"],
    hbcVersion: 94,
    layoutClass: "hbc94" as PassContext["layoutClass"],
    diagnostic: () => {},
    module,
  };
}

/** A global-function-shaped body: `K` module factories `_fn1.._fnK`, each a
 *  `func` statement with a small body that also references itself (the
 *  recursive self-reference `rewrite` must follow into the nested body), and
 *  one `__d(_fnN, N)` call per factory — the shape hermesc gives a React
 *  Native bundle's top level. */
function bundleShapedBody(k: number): { readonly body: readonly Stmt[]; readonly names: readonly string[] } {
  const names: string[] = ["global"];
  const body: Stmt[] = [];
  for (let n = 1; n <= k; n++) {
    names.push(`module${n}`);
    body.push({
      k: "func",
      name: `_fn${n}`,
      params: [{ name: "g" }, { name: "r" }],
      body: [
        { k: "decl", kind: "let", names: ["r0", "r1"] },
        { k: "expr", expr: { k: "assign", target: id("r0"), value: { k: "call", callee: id("r"), args: [lit(String(n))] } } },
        { k: "expr", expr: { k: "assign", target: id("r1"), value: { k: "member", obj: id("r0"), prop: lit("default"), computed: false } } },
        { k: "if", test: { k: "bin", op: "===", left: id("r1"), right: lit("undefined") }, then: [{ k: "return", arg: { k: "call", callee: id(`_fn${n}`), args: [id("g"), id("r")] } }], else: [] },
        { k: "return", arg: id("r1") },
      ],
    });
    body.push({ k: "expr", expr: { k: "call", callee: id("__d"), args: [id(`_fn${n}`), lit(String(n))] } });
  }
  return { body, names };
}

test("P-1: one fn-naming match carries every qualifying rename in the root list, not just the first", () => {
  const { body, names } = bundleShapedBody(5);
  const module = fakeModule(names);
  const ctx: PassContext = { ...baseCtx(module), applied: [], fnBody: body };
  const m = match(body, ctx);
  assert.ok(m !== null);
  assert.deepEqual(
    m.data.renames.map((r) => [r.n, r.from, r.to]),
    [
      [1, "_fn1", "module1"],
      [2, "_fn2", "module2"],
      [3, "_fn3", "module3"],
      [4, "_fn4", "module4"],
      [5, "_fn5", "module5"],
    ],
  );
  assert.equal(m.at.offset, 0, "the site offset is the first renamed statement");
});

test("P-1: fn-naming on a global-function-shaped body with 600 module factories is one applied site and finishes in linear time", () => {
  const { body, names } = bundleShapedBody(600);
  const module = fakeModule(names);
  const t0 = performance.now();
  const r = applyAstPasses(body, [fnNaming as Pass<readonly Stmt[]>], baseCtx(module));
  const ms = performance.now() - t0;
  assert.equal(r.abandoned.length, 0, JSON.stringify(r.abandoned.slice(0, 3)));
  assert.equal(r.applied.length, 1, "the whole batch is one site");
  const renamed = r.body.filter((s) => s.k === "func" && /^module\d+$/.test(s.name)).length;
  assert.equal(renamed, 600);
  assert.equal(JSON.stringify(r.body).includes("_fn"), false, "no _fnN reference survives, including the recursive self-references");
  // Before the fix this shape took O(K²·B): 600 driver iterations, each
  // re-classifying 600 candidates with two whole-body walks apiece, plus a
  // whole-body print per check — well over a minute. The bound is loose on
  // purpose (CI runners are slow); it is the order of magnitude that matters.
  const budget = 3000 * timeScale();
  assert.ok(ms < budget, `fn-naming took ${ms.toFixed(0)} ms on 600 factories (budget ${budget} ms, ${loadTag()})`);
});

/** `K` independent `rN = <pure-ish call>; use(rN);` pairs at the top level —
 *  the shape `expr-rebuild`'s R1a rule folds (single write, single read,
 *  immediately adjacent, `rN` dead after). Each fold's own forward scan is
 *  O(1) (the read sits right next to the store); the only way this could
 *  cost more than O(K) total is an eager whole-list rebuild per site.
 *
 *  Cycles through a small, fixed register alphabet (`REGS`) rather than a
 *  fresh name per candidate: a real Hermes register file is small and
 *  linear-scan-allocated, so a module-root function's thousands of
 *  `rN = …; …; __d(rN, …)` sites reuse the same handful of register names
 *  over and over (module N+`REGS`'s store is the next mention of the name
 *  module N used) — every `nextRelevant` search this shape triggers is
 *  short-distance by construction, the representative case, not the
 *  pathological "prove the name never recurs, scan to the true end" one a
 *  globally-unique name per site would be. */
const REGS = 8;
function foldCandidateRootBody(k: number): readonly Stmt[] {
  const body: Stmt[] = [];
  for (let n = 0; n < k; n++) {
    const reg = `r${n % REGS}`;
    body.push({ k: "expr", expr: { k: "assign", target: id(reg), value: { k: "call", callee: id("source"), args: [lit(String(n))] } } });
    body.push({ k: "expr", expr: { k: "call", callee: id("use"), args: [id(reg)] } });
  }
  return body;
}

test("expr-rebuild on a module-root-shaped list of 5,000 fold candidates finishes within a fixed CPU budget, not O(sites^2)", (t) => {
  const module = fakeModule(["global"]);
  const body = foldCandidateRootBody(5000);
  const ctx = baseCtx(module);
  // Locked (docs/PERF-TESTS.md "in-run vs ambient contention"): this is a
  // multi-second CPU-bound run in its own right, and it is one of the
  // "sibling perf files" the P-1 ratio test below is locked against.
  const on = withPerfLock(
    () =>
      cpuMs(() => {
        const r = applyAstPasses(body, [exprRebuild as unknown as Pass<readonly Stmt[]>], ctx);
        assert.equal(r.abandoned.length, 0, JSON.stringify(r.abandoned.slice(0, 3)));
        assert.equal(r.applied.length, 5000, "every independent fold site applies");
        assert.equal(JSON.stringify(r.body).includes('"k":"assign"'), false, "no folded store survives");
      }),
    t,
  );
  const budget = 15_000 * timeScale();
  assert.ok(on < budget, `expr-rebuild on 5,000 fold candidates took ${on.toFixed(0)} CPU ms (budget ${budget} ms, ${loadTag()})`);
});

// ---------------------------------------------------------------------------
// The pipeline ratio on the committed bundle.
// ---------------------------------------------------------------------------

// Tier-gated and locked (docs/PERF-TESTS.md "in-run vs ambient contention"):
// the absolute CPU budget stays timed; the 12x ratio was replaced by the counted
// gate (pipeline-work.test.ts) and is now only printed. History of the ratio
// flakes is in PERF-TESTS.md.
test("P-1: passes-on rn-template decompile finishes within an absolute CPU budget (ratio printed, counted gate in pipeline-work.test.ts)", { skip: tooBusyForTiming() }, (t) => {
  const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "bundles", "rn-template-0.72", "index.android.hbc")));
  const time = (passesOn: boolean): number =>
    cpuMs(() => {
      const r = decompile(bytes, { passes: passesOn ? {} : { none: true }, analysis: { strictEnv: false }, verify: false, resolveV98Ambiguity: true });
      assert.equal(r.module.functions.length, 4199);
    });
  // off, on, off, on under the lock; min-of-2 on each arm. The ratio is only
  // printed: the superlinear-term claim it used to carry is the counted gate
  // (pipeline-work.test.ts), which is load-immune and names the counter.
  const { off, on } = withPerfLock(() => {
    const off1 = time(false);
    const on1 = time(true);
    const off2 = time(false);
    const on2 = time(true);
    return { off: Math.min(off1, off2), on: Math.min(on1, on2) };
  }, t);
  t.diagnostic(`passes-on/passes-off CPU ratio ${(on / off).toFixed(1)} (on ${on.toFixed(0)} ms, off ${off.toFixed(0)} ms, ${loadTag()}); informational`);
  const absolute = 30_000 * timeScale();
  assert.ok(on < absolute, `passes-on decompile took ${on.toFixed(0)} CPU ms (budget ${absolute} ms, ${loadTag()})`);
});

// The part-2 output-hash pin (and its pin-move history) moved to
// pipeline-work.test.ts, where it shares one decompile with the counted gate.

// T4: the counters see the O(K^2) class of bug. Doubling K must at most
// ~double the framework work (linear 2x, quadratic 4x); load-immune.
interface Work {
  visits: number;
  matches: number;
  rounds: number;
  coldLen: number;
}
function workFor(run: () => void): Work {
  resetWorkCounters();
  run();
  const s = snapshotWorkCounters();
  return { visits: s.bStmtVisits, matches: s.bMatchCalls, rounds: s.bSiteRounds, coldLen: s.coldRegisterUsesLen };
}

test("T4: counted work doubles at most ~2.5x when K doubles (fn-naming, expr-rebuild; expr-rebuild visits <= 4.5x)", (t) => {
  const fnNamingRun = (k: number) => () => {
    const { body, names } = bundleShapedBody(k);
    applyAstPasses(body, [fnNaming as Pass<readonly Stmt[]>], baseCtx(fakeModule(names)));
  };
  const exprRun = (k: number) => () => {
    applyAstPasses(foldCandidateRootBody(k), [exprRebuild as unknown as Pass<readonly Stmt[]>], baseCtx(fakeModule(["global"])));
  };
  const fn = [workFor(fnNamingRun(200)), workFor(fnNamingRun(400))] as const;
  const ex = [workFor(exprRun(1000)), workFor(exprRun(2000))] as const;
  const within = (label: string, what: string, a: number, b: number, x: number): void => assert.ok(b <= a * x, `${label} ${what} ${a} -> ${b} (x${(b / a).toFixed(2)}, max x${x})`);
  // fn-naming: everything linear.
  within("fn-naming", "bStmtVisits", fn[0].visits, fn[1].visits, 2.5);
  within("fn-naming", "bMatchCalls", fn[0].matches, fn[1].matches, 2.5);
  // expr-rebuild applies one site per round and the budget charges the whole list size per round
  // (bStmtVisits is the W_PASS_BUDGET unit), so its visits are quadratic in applied sites by
  // definition: "quadratic, never cubic" (<= 4.5x on a doubling). Site rounds and whole-list
  // register-use rescans (coldRegisterUsesLen, the historical secondary term) stay linear. Scans inside
  // the rung (the B in K^2*B) are not counted: the timed synthetic above guards those.
  within("expr-rebuild", "bMatchCalls", ex[0].matches, ex[1].matches, 2.5);
  within("expr-rebuild", "bSiteRounds", ex[0].rounds, ex[1].rounds, 2.5);
  within("expr-rebuild", "coldRegisterUsesLen", ex[0].coldLen, ex[1].coldLen, 2.5);
  within("expr-rebuild", "bStmtVisits", ex[0].visits, ex[1].visits, 4.5);
  t.diagnostic(`expr-rebuild x2 K: rounds ${ex[0].rounds}->${ex[1].rounds} coldLen ${ex[0].coldLen}->${ex[1].coldLen} visits ${ex[0].visits}->${ex[1].visits} matches ${ex[0].matches}->${ex[1].matches}`);
});
