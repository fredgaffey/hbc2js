// T05 (crawler build plan): candidates, text values, layout (spec-ui-crawler §3.2, §3.4; AT-1/2/3 candidate parts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadShared } from "../../../src/crawl/shared/load.ts";
import type { CandidatesApi } from "../../../src/crawl/shared/candidates.js";
import type { TextValuesApi } from "../../../src/crawl/shared/text-values.js";
import type { LayoutApi } from "../../../src/crawl/shared/layout.js";
import type { JsonOp } from "../../../src/crawl/shared/tree.js";
import { T, paperTree, type Spec } from "./helpers-tree.ts";

const C = loadShared<CandidatesApi>("candidates");
const V = loadShared<TextValuesApi>("text-values");
const L = loadShared<LayoutApi>("layout");
const summary = (cs: ReturnType<CandidatesApi["find"]>): unknown => cs.map((c) => [c.kind, c.source, c.path]);

test("AT-1 candidates: Paper button gives one tap candidate with path [[RCTView,0]]; removal, disabled, pointerEvents:none exclude", () => {
  const ops: JsonOp[] = [
    { op: "createView", args: [3, "RCTView", 1, { accessible: true, accessibilityRole: "button" }] },
    { op: "createView", args: [5, "RCTText", 1, {}] },
    { op: "setChildren", args: [3, [5]] },
    { op: "setChildren", args: [1, [3]] },
  ];
  const m = T.replay("paper", ops);
  assert.deepEqual(summary(C.find(m.committed()!)), [["tap", "op-props", [["RCTView", 0]]]]);
  m.apply("manageChildren", [1, [], [], [], [], [0]]);
  assert.deepEqual(C.find(m.committed()!), []);
  const btn = { accessible: true, accessibilityRole: "button" };
  assert.deepEqual(C.find(paperTree([["RCTView", { ...btn, accessibilityState: { disabled: true } }]])), []);
  assert.deepEqual(C.find(paperTree([["RCTView", { ...btn, "aria-disabled": true }]])), []);
  assert.deepEqual(C.find(paperTree([["RCTView", { pointerEvents: "none" }, [["RCTView", btn]]]])), []);
  assert.equal(C.find(paperTree([["RCTView", { pointerEvents: "box-none" }, [["RCTView", btn]]]])).length, 1);
});

test("AT-2 candidates: Fabric fiber props give exactly the pressable node, source fiber; uncommitted nodes ignored", () => {
  const press = (): void => {};
  const h1 = { memoizedProps: {} };
  const h2 = { memoizedProps: { onPress: press } };
  const h3 = { pendingProps: { onPress: press } };
  const ops: JsonOp[] = [
    { op: "createNode", args: [2, "RCTView", 1, { collapsable: false }, h1] },
    { op: "createNode", args: [4, "RCTView", 1, {}, h2] },
    { op: "createNode", args: [6, "RCTText", 1, {}, h3] }, // never committed
    { op: "appendChild", args: [{ ref: 0 }, { ref: 1 }] },
    { op: "cloneNodeWithNewProps", args: [{ ref: 0 }, { testID: "x" }] },
    { op: "createChildSet", args: [1] },
    { op: "appendChildToSet", args: [{ ref: 5 }, { ref: 4 }] },
    { op: "completeRoot", args: [1, { ref: 5 }] },
  ];
  const cs = C.find(T.replay("fabric", ops).committed()!);
  assert.deepEqual(summary(cs), [["tap", "fiber", [["RCTView", 0], ["RCTView", 0]]]]);
  assert.equal(cs[0]!.node.tag, 4);
  // pendingProps are read when memoizedProps is absent
  const m = T.replay("fabric", [
    { op: "createNode", args: [8, "RCTView", 1, {}, h3] },
    { op: "createChildSet", args: [1] },
    { op: "appendChildToSet", args: [{ ref: 1 }, { ref: 0 }] },
    { op: "completeRoot", args: [1, { ref: 1 }] },
  ]);
  assert.deepEqual(summary(C.find(m.committed()!)), [["tap", "fiber", [["RCTView", 0]]]]);
});

test("candidate kinds: input, toggle, scroll; editable:false and disabled switch excluded", () => {
  const f = (): void => {};
  const tree = paperTree([
    ["AndroidTextInput", { editable: false }],
    ["AndroidTextInput", {}],
    ["RCTSinglelineTextInputView", { editable: true }],
    ["AndroidSwitch", { onValueChange: true }],
    ["AndroidSwitch", { onValueChange: true, disabled: true }],
    ["RCTScrollView", { onScroll: true }],
    ["RCTScrollView", {}],
  ]);
  assert.deepEqual(C.find(tree).map((c) => [c.kind, c.path[0]![1]]), [
    ["input", 1], ["input", 2], ["toggle", 3], ["scroll", 5],
  ]);
  void f;
});

test("modal top-most rule: only the last visible modal's subtree is live", () => {
  const btn = { accessible: true, accessibilityRole: "button" };
  const tree = paperTree([
    ["RCTView", btn],
    ["RCTModalHostView", { visible: true }, [["RCTView", btn]]],
    ["RCTModalHostView", { visible: false }, [["RCTView", btn]]],
    ["RCTModalHostView", { visible: true }, [["RCTView", btn], ["RCTView", btn]]],
  ]);
  assert.deepEqual(C.find(tree).map((c) => c.path), [
    [["RCTModalHostView", 3], ["RCTView", 0]], [["RCTModalHostView", 3], ["RCTView", 1]],
  ]);
  const hidden = paperTree([["RCTView", btn], ["RCTModalHostView", { visible: false }, [["RCTView", btn]]]]);
  assert.equal(C.find(hidden).length, 1);
});

test("leaf fallback: only when nothing else is found, non-text leaves, capped, tree order", () => {
  const leaves: [string, Record<string, unknown>][] = [["RCTText", {}], ["RCTView", {}], ["RCTImageView", {}], ["RCTView", {}]];
  const tree = paperTree([["RCTView", {}, leaves.map((l) => l as never)]]);
  const cs = C.find(tree);
  assert.deepEqual(summary(cs), [
    ["tap", "leaf", [["RCTView", 0], ["RCTView", 1]]],
    ["tap", "leaf", [["RCTView", 0], ["RCTImageView", 2]]],
    ["tap", "leaf", [["RCTView", 0], ["RCTView", 3]]],
  ]);
  assert.equal(C.find(tree, { leafCap: 2 }).length, 2);
  assert.equal(C.find(paperTree([["RCTView", {}, Array.from({ length: 40 }, () => ["RCTView", {}] as never)]])).length, 32);
  assert.deepEqual(C.find(paperTree([])), [], "root only: nothing");
  const withReal = paperTree([["RCTView", { accessible: true, accessibilityRole: "link" }], ["RCTView", {}]]);
  assert.deepEqual(summary(C.find(withReal)), [["tap", "op-props", [["RCTView", 0]]]]);
});

test("AT-3 text values: fixed table; placeholder is never read", () => {
  const CANARY = "PLACEHOLDER-CANARY";
  assert.equal(V.valueFor({ secureTextEntry: true }), "Hbc2js-Pass-1");
  assert.equal(V.valueFor({ keyboardType: "email-address" }), "crawler@example.invalid");
  assert.equal(V.valueFor({}), "hbc2js test");
  assert.equal(V.valueFor({ secureTextEntry: true, keyboardType: "email-address" }), "Hbc2js-Pass-1");
  assert.equal(V.valueFor({ placeholder: CANARY, defaultValue: CANARY, value: CANARY, secureTextEntry: false }), "hbc2js test");
  for (const v of Object.values(V.TABLE)) assert.ok(!v.includes("CANARY"));
  const tree = paperTree([["AndroidTextInput", { placeholder: CANARY }]]);
  assert.ok(!JSON.stringify(C.find(tree).map((c) => [c.kind, c.source, c.path])).includes(CANARY));
});

test("layout: deterministic box per depth-first index; centre is inside the box", () => {
  const tree = paperTree([["RCTView", {}, [["RCTText", {}], ["RCTText", {}]]], ["RCTView", {}]]);
  const boxes = L.boxes(tree);
  assert.deepEqual(boxes.map((b) => [b.x, b.y, b.w, b.h]), [0, 1, 2, 3, 4].map((i) => [0, 48 * i, 360, 48]));
  const leaf = tree.children[0]!.children[1]!;
  assert.deepEqual(L.boxOf(tree, leaf), { x: 0, y: 144, w: 360, h: 48, pageX: 0, pageY: 144 });
  assert.deepEqual(L.center(L.boxOf(tree, leaf)!), { x: 180, y: 168 });
  assert.equal(L.boxOf(tree, { tag: 9999, viewName: "X", props: {}, handle: null, children: [] }), null);
  // stable under a different allocation: same shape, same boxes
  assert.deepEqual(L.boxes(paperTree([["RCTView", {}, [["RCTText", {}], ["RCTText", {}]]], ["RCTView", {}]])), boxes);
});

// Mutation-testing additions (each fails against the named mutation of src/crawl/shared/*.js).
test("mutation: fiber tap handler on a disabled node is not a candidate (three disabled forms)", () => {
  const press = (): void => {};
  // a second, enabled pressable keeps the leaf fallback from kicking in
  const mk = (fp: Record<string, unknown>): ReturnType<typeof paperTree> => ({
    tag: 1, viewName: "<root>", props: {}, handle: null,
    children: [
      { tag: 2, viewName: "RCTView", props: {}, handle: { memoizedProps: fp }, children: [] },
      { tag: 3, viewName: "RCTView", props: {}, handle: { memoizedProps: { onPress: press } }, children: [] },
    ],
  });
  assert.equal(C.find(mk({ onPress: press })).length, 2);
  assert.deepEqual(summary(C.find(mk({ onPress: press, disabled: true }))), [["tap", "fiber", [["RCTView", 1]]]]);
  assert.deepEqual(summary(C.find(mk({ onPress: press, "aria-disabled": true }))), [["tap", "fiber", [["RCTView", 1]]]]);
  assert.deepEqual(summary(C.find(mk({ onPress: press, accessibilityState: { disabled: true } }))), [["tap", "fiber", [["RCTView", 1]]]]);
});

test("mutation: op-props tap roles (tab), focusable, root exclusion, switch fiber source", () => {
  // a plain accessible sibling keeps the leaf fallback off, so only the op-props rule can match
  const anchor: Spec = ["RCTView", { accessible: true }];
  assert.equal(C.find(paperTree([anchor, ["RCTView", { accessibilityRole: "tab" }]])).length, 2, "tab role");
  assert.equal(C.find(paperTree([anchor, ["RCTView", { focusable: true }]])).length, 2, "focusable");
  const root = paperTree([["RCTView", {}]]);
  root.props = { accessible: true, accessibilityRole: "button" };
  assert.ok(C.find(root).every((c) => c.path.length > 0), "the root is never a candidate");
  const sw: ReturnType<typeof paperTree> = {
    tag: 1, viewName: "<root>", props: {}, handle: null,
    children: [{ tag: 2, viewName: "RCTSwitch", props: {}, handle: { memoizedProps: { onValueChange: () => 0 } }, children: [] }],
  };
  assert.deepEqual(summary(C.find(sw)), [["toggle", "fiber", [["RCTSwitch", 0]]]]);
});

test("mutation: text value only for secureTextEntry === true (truthy strings do not count)", () => {
  assert.equal(V.valueFor({ secureTextEntry: "yes" } as never), "hbc2js test");
  assert.equal(V.valueFor({ keyboardType: "email-address", secureTextEntry: 1 } as never), "crawler@example.invalid");
});
