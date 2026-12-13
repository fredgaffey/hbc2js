// P-1 F1 (design/p1-perf-plan): `registerUses` of the whole function is
// carried across a stage-B fold that edits a *nested* list (an `if`/loop/
// `try` body), not only across one that edits `fnBody` itself. The carried
// map must equal a cold recomputation key for key (exactness is the point:
// a wrong count would silently change which sites fold), and the next
// driver iteration must find it memoised instead of re-walking the function.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { _hasPendingSpliceWindowForTests, _setColdRegisterUsesProbeForTests, applyAstPasses, noteRegisterUsesSplice, registerUses, registerUsesIfMemoised } from "../../../src/passes/ast.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import type { ModuleView } from "../../../src/passes/tree.ts";
import type { Pass, PassContext } from "../../../src/passes/types.ts";

function fakeModule(): ModuleView {
  return {
    functionCount: 1,
    functionName: (): string => "global",
    isGlobalFunction: (index: number): boolean => index === 0,
    envSlotAccesses: (): readonly { readonly functionIndex: number; readonly offset: number }[] => [],
    depsVerdict: (): null => null,
  };
}

function baseCtx(): Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> {
  return {
    analysis: null as unknown as PassContext["analysis"],
    functionIndex: 0,
    cfg: {} as PassContext["cfg"],
    hbcVersion: 94,
    layoutClass: "hbc94" as PassContext["layoutClass"],
    diagnostic: () => {},
    module: fakeModule(),
  };
}

/** `rN = source(n); use(rN);` -- one R1a fold site. */
function pair(reg: string, n: number): Stmt[] {
  return [
    { k: "expr", expr: { k: "assign", target: id(reg), value: { k: "call", callee: id("source"), args: [lit(String(n))] } } },
    { k: "expr", expr: { k: "call", callee: id("use"), args: [id(reg)] } },
  ];
}

/** Fold sites inside an `if`, a `while`, a `try` block, a `labeled` body,
 *  an `else`, a `switch` case and a `finally`, plus root-level statements that keep other registers alive
 *  (so the map has entries the folds must leave alone). */
function nestedBody(): readonly Stmt[] {
  return [
    { k: "expr", expr: { k: "assign", target: id("r9"), value: { k: "call", callee: id("init"), args: [] } } },
    { k: "if", test: id("r9"), then: [...pair("r1", 1), ...pair("r2", 2)], else: pair("r3", 3) },
    { k: "while", label: null, test: id("r9"), body: [...pair("r6", 4), { k: "expr", expr: { k: "call", callee: id("keep"), args: [id("r9")] } }] },
    { k: "try", block: pair("r4", 5), param: null, handler: [{ k: "expr", expr: { k: "call", callee: id("h"), args: [id("r9")] } }] },
    { k: "labeled", label: "L", body: [{ k: "if", test: id("r9"), then: pair("r5", 6), else: [] }] },
    { k: "switch", disc: id("r9"), cases: [{ test: lit("a"), body: [...pair("r7", 7), { k: "break", label: null } as Stmt] }] },
    { k: "try", block: [{ k: "expr", expr: { k: "call", callee: id("t"), args: [id("r9")] } }], param: null, handler: [], finalizer: pair("r8", 8) },
    { k: "expr", expr: { k: "call", callee: id("done"), args: [id("r9")] } },
  ];
}

/** A cold recomputation: a deep copy has fresh identities at every level,
 *  so no list or statement memo can answer for it. */
function cold(body: readonly Stmt[]): ReadonlyMap<string, unknown> {
  return registerUses(structuredClone(body) as readonly Stmt[]);
}

test("F1: registerUses is carried across nested-list folds, equal to a cold recomputation", () => {
  const seen = new Set<readonly Stmt[]>();
  const generations: { body: readonly Stmt[]; memoised: boolean }[] = [];
  const probe: Pass<unknown> = {
    ...(exprRebuild as unknown as Pass<unknown>),
    match(list, ctx) {
      const fnBody = ctx.fnBody!;
      if (!seen.has(fnBody)) {
        seen.add(fnBody);
        generations.push({ body: fnBody, memoised: registerUsesIfMemoised(fnBody) !== undefined });
        registerUses(fnBody); // warm the base the next splice derives from
      }
      return (exprRebuild as unknown as Pass<unknown>).match(list, ctx);
    },
  };
  const r = applyAstPasses(nestedBody(), [probe as Pass<readonly Stmt[]>], baseCtx());
  assert.equal(r.abandoned.length, 0, JSON.stringify(r.abandoned));
  assert.equal(r.applied.length, 8, "all eight nested sites fold");
  assert.equal(generations.length, 9, "one fnBody generation per fold plus the initial one");
  // Exactness first: every memoised map (carried or not) equals a cold walk.
  for (const g of generations) assert.deepEqual(registerUses(g.body), cold(g.body));
  // Then the carry itself: every generation after the first was memoised
  // before anyone asked for it.
  assert.deepEqual(
    generations.map((g) => g.memoised),
    [false, true, true, true, true, true, true, true, true],
  );
});

test("F1: the shadow check (HBC2JS_PERF_SHADOW=1) accepts every carried map on the nested body", () => {
  const prev = process.env.HBC2JS_PERF_SHADOW;
  process.env.HBC2JS_PERF_SHADOW = "1";
  try {
    const probe: Pass<unknown> = {
      ...(exprRebuild as unknown as Pass<unknown>),
      match(list, ctx) {
        registerUses(ctx.fnBody!); // a carried hit is re-verified cold here
        return (exprRebuild as unknown as Pass<unknown>).match(list, ctx);
      },
    };
    const r = applyAstPasses(nestedBody(), [probe as Pass<readonly Stmt[]>], baseCtx());
    assert.equal(r.applied.length, 8);
  } finally {
    if (prev === undefined) delete process.env.HBC2JS_PERF_SHADOW;
    else process.env.HBC2JS_PERF_SHADOW = prev;
  }
});

test("F1: the shadow check throws E_PASS_CRASH on a carried map that disagrees with a cold walk", () => {
  const prev = process.env.HBC2JS_PERF_SHADOW;
  process.env.HBC2JS_PERF_SHADOW = "1";
  try {
    const before = nestedBody();
    registerUses(before);
    const after = before.slice(1); // drops `r9 = init()`
    // A deliberately wrong window (claims nothing changed) stands in for a
    // carry bug: the derived map still counts the dropped write.
    noteRegisterUsesSplice(before, after, new Map(), new Map());
    assert.throws(() => registerUses(after), /HBC2JS_PERF_SHADOW: carried registerUses differs from a cold walk at r9/);
  } finally {
    if (prev === undefined) delete process.env.HBC2JS_PERF_SHADOW;
    else process.env.HBC2JS_PERF_SHADOW = prev;
  }
});

// The plan's counted, load-immune pin: K `if (c) { rN = source(); use(rN); }`
// at the root. Without the carry every nested fold costs the next iteration
// one cold whole-function walk (~K of them); with it, only the first.
test("F1: K nested folds cost O(1) cold whole-function registerUses walks, not ~K", () => {
  const K = 400;
  const body: Stmt[] = [];
  for (let n = 0; n < K; n++) body.push({ k: "if", test: id("c"), then: pair(`r${n}`, n), else: [] });
  const bigWalks: number[] = [];
  _setColdRegisterUsesProbeForTests((len) => {
    if (len > K / 2) bigWalks.push(len);
  });
  try {
    const r = applyAstPasses(body, [exprRebuild as unknown as Pass<readonly Stmt[]>], baseCtx());
    assert.equal(r.applied.length, K);
  } finally {
    _setColdRegisterUsesProbeForTests(undefined);
  }
  assert.ok(bigWalks.length <= 2, `cold whole-function registerUses walks: ${bigWalks.length}`);
});

// Review finding 1 (memory): the window record must not chain earlier
// generations of an edited list alive. Before the fix each window, keyed on
// `after`, strongly held `before` -- itself the previous generation's
// `after` key -- so the newest list kept every older one reachable.
// GC-based: `--expose-gc` set at runtime, `gc` fetched from a fresh context.
test("F1: splice windows do not keep earlier list generations alive", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const build = (): { first: WeakRef<readonly Stmt[]>; last: readonly Stmt[] } => {
    let cur: readonly Stmt[] = [...nestedBody()];
    const first = new WeakRef(cur);
    registerUses(cur);
    for (let g = 0; g < 8; g++) {
      const next = [...cur];
      noteRegisterUsesSplice(cur, next, new Map(), new Map());
      cur = next;
    }
    return { first, last: cur };
  };
  const { first, last } = build();
  await new Promise((r) => setImmediate(r)); // WeakRef targets are kept for the current job
  gc();
  assert.equal(first.deref(), undefined, "generation 0 is still reachable from the newest list's window");
  assert.ok(registerUsesIfMemoised(last) !== undefined); // `last` stays alive and memoised
});

// Review finding 2: `registerUsesIfMemoised` (isDeadAfter's warm D-b read)
// must run the same shadow re-walk as `registerUses`.
test("F1: the shadow check also covers carried maps read through registerUsesIfMemoised", () => {
  const prev = process.env.HBC2JS_PERF_SHADOW;
  process.env.HBC2JS_PERF_SHADOW = "1";
  try {
    const before = nestedBody();
    registerUses(before);
    const after = before.slice(1); // drops `r9 = init()`
    noteRegisterUsesSplice(before, after, new Map(), new Map()); // deliberately wrong window
    assert.throws(() => registerUsesIfMemoised(after), /HBC2JS_PERF_SHADOW: carried registerUses differs from a cold walk at r9/);
  } finally {
    if (prev === undefined) delete process.env.HBC2JS_PERF_SHADOW;
    else process.env.HBC2JS_PERF_SHADOW = prev;
  }
});

// Finding 1, structural half: the driver consumes the window on every
// splice (root and nested), so after a whole fold run nothing is held.
test("F1: no splice window is left held after the driver's fold run", () => {
  const r = applyAstPasses(nestedBody(), [exprRebuild as unknown as Pass<readonly Stmt[]>], baseCtx());
  assert.equal(r.applied.length, 8);
  assert.equal(_hasPendingSpliceWindowForTests(), false);
});
