// T04 (crawler build plan): op-stream tree model, Paper + Fabric (spec-ui-crawler §3.1, §6.2),
// shared in-VM core (src/crawl/shared/tree.js). AT-1 / AT-2 tree parts; manageChildren order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadShared } from "../../../src/crawl/shared/load.ts";
import type { TreeApi, TreeNode, JsonOp } from "../../../src/crawl/shared/tree.js";

const T = loadShared<TreeApi>("tree");
const op = (name: string, ...args: unknown[]): JsonOp => ({ op: name, args });
const shape = (n: TreeNode): unknown => [n.tag, n.viewName, n.children.map(shape)];
const tags = (n: TreeNode | null): number[] => (n ? [n.tag, ...n.children.flatMap(tags)] : []);

const AT1 = [
  op("createView", 3, "RCTView", 1, { accessible: true, accessibilityRole: "button" }),
  op("createView", 5, "RCTText", 1, {}),
  op("setChildren", 3, [5]),
  op("setChildren", 1, [3]),
];

test("AT-1 tree: Paper op list gives the committed tree from root 1", () => {
  assert.equal(T.replay("paper", AT1.slice(0, 3)).committed(), null, "nothing committed before the root setChildren");
  const m = T.replay("paper", AT1);
  const t = m.committed();
  assert.ok(t);
  assert.deepEqual(shape(t), [1, T.ROOT_VIEW, [[3, "RCTView", [[5, "RCTText", []]]]]]);
  assert.deepEqual(t.children[0]!.props, { accessible: true, accessibilityRole: "button" });
  assert.deepEqual(m.committedRoots(), [1]);
});

test("AT-1 tree: manageChildren removal empties the root; updateView merges and null deletes", () => {
  const m = T.replay("paper", [...AT1, op("updateView", 3, "RCTView", { accessibilityState: { disabled: true }, accessible: null })]);
  assert.deepEqual(m.committed()!.children[0]!.props, { accessibilityRole: "button", accessibilityState: { disabled: true } });
  m.apply("manageChildren", [1, [], [], [], [], [0]]);
  assert.deepEqual(m.committed()!.children, []);
  m.apply("setChildren", [1, [5]]);
  m.apply("removeSubviewsFromContainerWithID", [1]);
  assert.deepEqual(m.committed()!.children, []);
});

test("Paper replaceExistingNonRootView swaps the node in its parent", () => {
  const m = T.replay("paper", [...AT1, op("createView", 7, "RCTImageView", 1, {}), op("replaceExistingNonRootView", 5, 7)]);
  assert.deepEqual(shape(m.committed()!), [1, T.ROOT_VIEW, [[3, "RCTView", [[7, "RCTImageView", []]]]]]);
});

function managed(before: number[], moveFrom: number[], moveTo: number[], add: number[], addAt: number[], remove: number[]): number[] {
  const ops = [...[...before, ...add].map((t) => op("createView", t, "RCTView", 1, {})), op("setChildren", 1, before),
    op("manageChildren", 1, moveFrom, moveTo, add, addAt, remove)];
  return T.replay("paper", ops).committed()!.children.map((c) => c.tag);
}

test("manageChildren order: removals and moves come out first (original indices), then inserts by ascending index", () => {
  assert.deepEqual(managed([11, 12, 13, 14, 15], [0], [3], [20], [1], [2]), [12, 20, 14, 11, 15]);
  assert.deepEqual(managed([11, 12], [0, 1], [1, 0], [], [], []), [12, 11], "swap by moves");
  assert.deepEqual(managed([11, 12, 13, 14, 15], [], [], [], [], [3, 1]), [11, 13, 15], "unsorted removals use original indices");
  assert.deepEqual(managed([11, 12], [], [], [20, 21], [2, 0], []), [21, 11, 20, 12], "adds applied in ascending index order");
  assert.deepEqual(managed([11, 12, 13], [2], [0], [20], [3], [0]), [13, 12, 20], "move + remove + add at end");
});

test("Paper ui.op normal form: canonical tags by first appearance (root = 0), sorted props, functions as <fn>", () => {
  const m = T.replay("paper", [...AT1, op("dispatchViewManagerCommand", 3, "focus", []), op("measure", 3, () => 0), op("somethingNew", 3, "x")]);
  assert.deepEqual(m.ops, [
    { op: "createView", tag: 1, viewName: "RCTView", root: 0, props: { accessibilityRole: "button", accessible: true } },
    { op: "createView", tag: 2, viewName: "RCTText", root: 0, props: {} },
    { op: "setChildren", tag: 1, children: [2] },
    { op: "setChildren", tag: 0, children: [1] },
    { op: "dispatchViewManagerCommand", tag: 1, command: "focus", args: [] },
    { op: "measure", tag: 1, args: ["<fn>"] },
    { op: "somethingNew", args: [3, "x"] },
  ]);
  assert.equal(m.canon(1), 0);
  assert.equal(m.canon(5), 2);
  // The same stream with different allocation (offset tags, root 11) has the same normal form.
  const shifted = AT1.map((o) => ({ op: o.op, args: o.args.map((a) => (typeof a === "number" ? a + 100 : Array.isArray(a) ? a.map((x) => x + 100) : a)) }));
  shifted[0]!.args[3] = { accessibilityRole: "button", accessible: true }; // key order differs
  assert.deepEqual(T.replay("paper", shifted).ops, T.replay("paper", AT1).ops);
  assert.deepEqual(T.normValue({ b: [() => 1, { d: 1, c: null }], a: "s" }, m), { a: "s", b: ["<fn>", { c: null, d: 1 }] });
  assert.deepEqual(m.canonTree(m.committed()!), {
    tag: 0, viewName: T.ROOT_VIEW, props: {}, children: [
      { tag: 1, viewName: "RCTView", props: { accessibilityRole: "button", accessible: true }, children: [
        { tag: 2, viewName: "RCTText", props: {}, children: [] }] }] });
});

const press = (): void => {};
const h1 = { memoizedProps: {} };
const h2 = { memoizedProps: { onPress: press } };
const h3 = { memoizedProps: { onPress: press } };
const AT2 = [
  op("createNode", 2, "RCTView", 1, { collapsable: false }, h1), // 0
  op("createNode", 4, "RCTView", 1, {}, h2), // 1
  op("createNode", 6, "RCTText", 1, {}, h3), // 2: never committed
  op("appendChild", { ref: 0 }, { ref: 1 }), // 3
  op("cloneNodeWithNewProps", { ref: 0 }, { testID: "x", collapsable: null }), // 4
  op("createChildSet", 1), // 5
  op("appendChildToSet", { ref: 5 }, { ref: 4 }), // 6
  op("completeRoot", 1, { ref: 5 }), // 7
];

test("AT-2 tree: Fabric committed tree is the last completeRoot; uncommitted nodes ignored; handles kept", () => {
  const m = T.replay("fabric", AT2);
  const t = m.committed()!;
  assert.deepEqual(shape(t), [1, T.ROOT_VIEW, [[2, "RCTView", [[4, "RCTView", []]]]]]);
  assert.deepEqual(t.children[0]!.props, { testID: "x" });
  assert.equal(t.children[0]!.children[0]!.handle, h2);
  assert.ok(!tags(t).includes(6));
  // persistence: the pre-clone node is unchanged
  assert.deepEqual(m.results[0]!.props, { collapsable: false });
  // a later completeRoot replaces the earlier one entirely
  const m2 = T.replay("fabric", [...AT2,
    op("createChildSet", 1), op("appendChildToSet", { ref: 8 }, { ref: 2 }), op("completeRoot", 1, { ref: 8 })]);
  assert.deepEqual(tags(m2.committed()), [1, 6]);
});

test("Fabric clone variants: children kept, cleared, props merged", () => {
  const m = T.replay("fabric", [
    op("createNode", 2, "RCTView", 1, { a: 1 }, null), op("createNode", 4, "RCTView", 1, {}, null),
    op("appendChild", { ref: 0 }, { ref: 1 }),
    op("cloneNode", { ref: 0 }), op("cloneNodeWithNewChildren", { ref: 0 }),
    op("cloneNodeWithNewChildrenAndProps", { ref: 0 }, { b: 2 }), op("cloneNodeWithNewProps", { ref: 0 }, { a: 3 }),
  ]);
  const r = m.results as TreeNode[];
  assert.deepEqual(r.slice(3).map((n) => [n.children.length, n.props]),
    [[1, { a: 1 }], [0, { a: 1 }], [0, { a: 1, b: 2 }], [1, { a: 3 }]]);
  assert.ok(r.slice(3).every((n) => n.tag === 2));
});

test("Fabric ui.op normal form and event handler capture", () => {
  const m = T.replay("fabric", AT2);
  assert.deepEqual(m.ops, [
    { op: "createNode", tag: 1, viewName: "RCTView", root: 0, props: { collapsable: false } },
    { op: "createNode", tag: 2, viewName: "RCTView", root: 0, props: {} },
    { op: "createNode", tag: 3, viewName: "RCTText", root: 0, props: {} },
    { op: "appendChild", tag: 1, child: 2 },
    { op: "cloneNodeWithNewProps", tag: 1, props: { collapsable: null, testID: "x" } },
    { op: "createChildSet", root: 0, set: 0 },
    { op: "appendChildToSet", set: 0, child: 1 },
    { op: "completeRoot", root: 0, children: [1] },
  ]);
  const fn = (): void => {};
  m.apply("registerEventHandler", [fn]);
  assert.equal(m.eventHandler, fn);
  m.apply("dispatchCommand", [m.results[1], "focus", []]);
  m.apply("measure", [m.results[1], fn]);
  assert.deepEqual(m.ops.slice(-3), [
    { op: "registerEventHandler" },
    { op: "dispatchCommand", tag: 2, command: "focus", args: [] },
    { op: "measure", args: [{ $node: 2 }, "<fn>"] },
  ]);
});
