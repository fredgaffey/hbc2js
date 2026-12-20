// review-fix1804 F1: the joined non-capturing host is the lowest common
// ancestor of the creators under the FINAL placement. Shape (fn indices):
// global G=0 with children A=1 and B=2; `c`=3 had home A but the joined rule
// (W_JOINED_REHOSTED) lifted it to G; `f`=4 captures nothing and is created in
// `c` and in `A`. Computed before c's move, the LCA was A, and c (now under G)
// read an unbound `_fn4`. emitModule now calls `joinNoCaptureHosts` after the
// last parent move; this pins the helper's contract on the synthetic tree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { joinNoCaptureHosts } from "../../../src/emit/placement.ts";

const run = (parent: [number, number | null][], sites: Record<number, string[]>, opts: { captures?: number[]; copies?: number[] } = {}) => {
  const parentOf = new Map<number, number | null>(parent);
  const joined = joinNoCaptureHosts({
    functionCount: parent.length,
    globalIndex: 0,
    parentOf,
    capturesNothing: (f) => !(opts.captures ?? []).includes(f),
    hasCopies: (f) => (opts.copies ?? []).includes(f),
    creationSites: (f) => sites[f],
  });
  return { parentOf, joined };
};
const SITES = { 1: ["0:5"], 2: ["0:9"], 3: ["1:4", "2:4"], 4: ["3:2", "1:8"] };

test("fix1804 F1: f is hosted at the LCA of its creators AFTER c moved to G (G, not A)", () => {
  const { parentOf, joined } = run([[0, null], [1, 0], [2, 0], [3, 0], [4, null]], SITES, { captures: [3] });
  assert.equal(parentOf.get(4), 0);
  assert.deepEqual([...joined], [4]);
});

test("fix1804 F1: the same helper on the PRE-move tree picks A -- why it must run after the moves", () => {
  const { parentOf } = run([[0, null], [1, 0], [2, 0], [3, 1], [4, null]], SITES, { captures: [3] });
  assert.equal(parentOf.get(4), 1);
});

test("fix1804: refuses a single creator, a creator inside f's own subtree, copies, and capturing functions", () => {
  const tree: [number, number | null][] = [[0, null], [1, 0], [2, 0], [3, 4], [4, null]];
  assert.equal(run(tree, { 4: ["1:1"] }).parentOf.get(4), null);
  assert.equal(run(tree, { 4: ["1:1", "3:1"] }).parentOf.get(4), null);
  assert.equal(run(tree, { 4: ["1:1", "2:1"] }, { copies: [4] }).parentOf.get(4), null);
  assert.equal(run(tree, { 4: ["1:1", "2:1"] }, { captures: [4] }).parentOf.get(4), null);
  assert.equal(run(tree, { 4: ["1:1", "2:1"] }).parentOf.get(4), 0);
});
