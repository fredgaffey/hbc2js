// review-fix1804 F1, driven through the real emit layout (`emitLayoutTransfer`
// -> `buildEmitLayout`, so the PASS ORDER is under test, not just the helper)
// on a synthetic module: global G=0 creates A=1 and B=2 (non-capturing);
// `c`=3 captures A's environment (home A) but is created in A and in B over
// two different environments, so the joined rule (W_JOINED_REHOSTED) lifts it
// to G; `f`=4 captures nothing and is created in `c` and in A.
// - The join must see c's FINAL home: f's host is G (computed before c moved
//   it would be A, and c's site would read an unbound `_fn4`).
// - When the per-creator rule refuses f (here: a creator whose CFG cannot be
//   built), f must fall back to module scope, not stay declared inside G.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emitLayoutTransfer } from "../../../src/emit/index.ts";

type Insn = { name: string; offset: number; operands: { value: number }[] };
const closure = (offset: number, fn: number): Insn => ({ name: "CreateClosure", offset, operands: [{ value: 0 }, { value: 0 }, { value: fn }] });
const cfgOf = (insns: Insn[]) => ({
  entry: 0,
  blocks: [{ id: 0, start: 0, end: 100, succs: [], instructions: insns }],
  exceptionSuccs: new Map(),
  generator: { suspendPoints: [] },
});

function analysis(brokenCfg: ReadonlySet<number> = new Set()) {
  const code: Record<number, Insn[]> = {
    0: [closure(5, 1), closure(9, 2)],
    1: [closure(4, 3), closure(8, 4)],
    2: [closure(4, 3)],
    3: [closure(2, 4)],
    4: [],
  };
  return {
    module: { functions: [0, 1, 2, 3, 4].map(() => ({})), header: { globalCodeIndex: 0 } },
    envGraph: {
      closureEnvOf: new Map<number, number | null>([[1, null], [2, null], [3, 0], [4, null]]),
      closureCreationSites: new Map<number, Map<string, number | null>>([
        [1, new Map([["0:5", null]])],
        [2, new Map([["0:9", null]])],
        [3, new Map([["1:4", 0], ["2:4", 1]])],
        [4, new Map([["3:2", null], ["1:8", null]])],
      ]),
      closureCopies: new Map(),
      nodes: [
        { id: 0, ownerFunction: 1, size: 0, createOffset: 0 },
        { id: 1, ownerFunction: 2, size: 0, createOffset: 0 },
      ],
      slots: [],
      envViewHandles: new Set(),
      envInSlot: new Map(),
    },
    cfg(i: number) {
      if (brokenCfg.has(i)) throw new Error(`no cfg for fn#${i}`);
      return cfgOf(code[i] ?? []);
    },
  };
}

test("fix1804 F1 (layout order): c is lifted to G and f is joined at G, inlined in both creators", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const layout = emitLayoutTransfer(analysis() as any);
  assert.equal(layout.parentOf.get(3), 0, "precondition: the joined rule lifted c to G");
  assert.equal(layout.parentOf.get(4), 0, "f is hosted at the LCA of its creators' FINAL homes");
  assert.ok(layout.perCreatorFns.has(4), "f is a function expression at every site");
});

test("fix1804 F1 (fallback): a joined f the per-creator rule refuses goes back to module scope", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const layout = emitLayoutTransfer(analysis(new Set([3])) as any);
  assert.ok(!layout.perCreatorFns.has(4), "precondition: per-creator refused f");
  assert.equal(layout.parentOf.get(4), null);
  for (const kids of layout.childrenOf.values()) assert.ok(!kids.includes(4));
});
