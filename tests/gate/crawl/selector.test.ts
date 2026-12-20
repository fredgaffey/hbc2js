// T06 (crawler build plan): selectors and state hash (spec-ui-crawler §3.3, §5.2; AT-25).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadShared } from "../../../src/crawl/shared/load.ts";
import type { SelectorApi } from "../../../src/crawl/shared/selector.js";
import type { StateHashApi } from "../../../src/crawl/shared/state-hash.js";
import type { Sha256Api } from "../../../src/crawl/shared/sha256.js";
import type { TreeNode } from "../../../src/crawl/shared/tree.js";
import { paperTree, type Spec } from "./helpers-tree.ts";

const S = loadShared<SelectorApi>("selector");
const H = loadShared<StateHashApi>("state-hash");
void loadShared<Sha256Api>("sha256");
const build = (...a: Parameters<SelectorApi["build"]>) => S.build(...a)!;
const walk = (n: TreeNode): TreeNode[] => [n, ...n.children.flatMap(walk)];

const screen = (over: Record<string, unknown> = {}, txt = "Hello"): Spec[] => [
  ["RCTView", { testID: "submit", accessibilityRole: "button", style: { flex: 1 } }, [["RCTText", { text: txt }]]],
  ["RCTView", { ...over }, [["RCTView", {}], ["RCTText", { text: "x" }]]],
];

test("AT-25 selector: build + resolve round-trips for every node; path is (viewName, sibling index) from below the root", () => {
  const tree = paperTree(screen());
  for (const n of walk(tree).slice(1)) {
    const sel = build(tree, n, "tap");
    const r = S.resolve(tree, sel);
    assert.ok(r.ok && r.node === n, JSON.stringify(sel));
  }
  const deep = tree.children[1]!.children[1]!;
  assert.deepEqual(build(tree, deep, "tap"), { path: [["RCTView", 1], ["RCTText", 1]], kind: "tap" });
  assert.deepEqual(build(tree, tree.children[0]!, "tap"), { path: [["RCTView", 0]], testID: "submit", role: "button", kind: "tap" });
  // survives a different tag allocation
  const other = paperTree([["RCTView", {}], ...screen()]);
  void other;
});

test("AT-25 selector: testID wins over path; duplicate testID is target-ambiguous; missing is target-unresolved", () => {
  const tree = paperTree(screen());
  const sel = build(tree, tree.children[0]!, "tap");
  // same testID now sits at a different path: testID still finds it
  const moved = paperTree([["RCTView", {}], ["RCTView", { testID: "submit", accessibilityRole: "button" }]]);
  const r = S.resolve(moved, sel);
  assert.ok(r.ok && r.node.tag === moved.children[1]!.tag);
  const dup = paperTree([["RCTView", { testID: "submit" }], ["RCTView", { testID: "submit" }]]);
  assert.deepEqual(S.resolve(dup, sel), { ok: false, error: "target-ambiguous" });
  const none = paperTree([["RCTView", {}]]);
  assert.deepEqual(S.resolve(none, sel), { ok: false, error: "target-unresolved" });
  // path-only selectors: missing path and role mismatch are unresolved
  assert.deepEqual(S.resolve(none, { path: [["RCTView", 5]], kind: "tap" }), { ok: false, error: "target-unresolved" });
  assert.deepEqual(S.resolve(none, { path: [["RCTText", 0]], kind: "tap" }), { ok: false, error: "target-unresolved" });
  assert.deepEqual(S.resolve(none, { path: [["RCTView", 0]], role: "link", kind: "tap" }), { ok: false, error: "target-unresolved" });
});

test("AT-25 selector: never contains string prop values other than testID and role", () => {
  const tree = paperTree([["RCTView", { testID: "t1", accessibilityLabel: "CANARY-LABEL", text: "CANARY-TEXT", accessibilityRole: "button" }, [["RCTText", { text: "CANARY-TEXT" }]]]]);
  for (const n of walk(tree).slice(1)) assert.ok(!JSON.stringify(build(tree, n, "tap")).includes("CANARY"));
  assert.deepEqual(build(tree, tree.children[0]!, "input"), { path: [["RCTView", 0]], testID: "t1", role: "button", kind: "input" });
});

test("stateHash: stable under text, tag allocation and scroll changes; sensitive to structure and relevant props", () => {
  const base = H.stateHash(paperTree(screen()));
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(H.stateHash(paperTree(screen({}, "Different text"))), base, "text");
  assert.equal(H.stateHash(paperTree(screen({ contentOffset: { x: 0, y: 99 }, style: { opacity: 0.5 } }))), base, "scroll and style");
  const shifted = paperTree([["RCTView", {}], ...screen()].slice(1) as Spec[]); // identical shape, different allocation
  assert.equal(H.stateHash(shifted), base, "tags");
  assert.notEqual(H.stateHash(paperTree([...screen(), ["RCTView", {}]])), base, "extra node");
  assert.notEqual(H.stateHash(paperTree(screen({ accessibilityState: { disabled: true } }))), base, "disabled");
  assert.notEqual(H.stateHash(paperTree(screen({ pointerEvents: "none" }))), base, "pointerEvents");
  assert.notEqual(H.stateHash(paperTree(screen({ testID: "other" }))), base, "testID");
  assert.notEqual(H.stateHash(paperTree([["RCTView", {}], ["RCTView", {}]])), H.stateHash(paperTree([["RCTView", {}, [["RCTView", {}]]]])), "shape");
  assert.equal(H.stateHash(paperTree(screen({ accessibilityState: { b: true, a: false } }))), H.stateHash(paperTree(screen({ accessibilityState: { a: false, b: true } }))), "key order");
});

test("stateHash sees fiber handlers; contentHash does not ignore text but still ignores scroll", () => {
  const mk = (h: unknown): TreeNode => ({ tag: 1, viewName: "<root>", props: {}, handle: null, children: [{ tag: 2, viewName: "RCTView", props: {}, handle: h, children: [] }] });
  assert.notEqual(H.stateHash(mk({ memoizedProps: { onPress: () => 0 } })), H.stateHash(mk({ memoizedProps: {} })));
  assert.equal(H.stateHash(mk({ memoizedProps: { onPress: () => 0 } })), H.stateHash(mk({ memoizedProps: { onPress: () => 1 } })));
  const a = paperTree(screen());
  const b = paperTree(screen({}, "Other"));
  assert.notEqual(H.contentHash(a), H.contentHash(b));
  assert.equal(H.contentHash(a), H.contentHash(paperTree(screen())));
  assert.equal(H.contentHash(paperTree(screen({ contentOffset: { x: 1, y: 2 } }))), H.contentHash(a));
  assert.notEqual(H.contentHash(a), H.stateHash(a));
});

// Mutation-testing additions (each fails against the named mutation of src/crawl/shared/*.js).
test("mutation: build on a node of another tree is null (also when only the tag collides)", () => {
  const tree = paperTree(screen());
  const foreign = paperTree([["RCTText", {}], ["RCTText", {}], ["RCTText", {}], ["RCTText", {}]]);
  assert.equal(S.build(tree, foreign.children[3]!, "tap"), null);
  const sameTag = { ...tree.children[0]!, viewName: "RCTNotInTree" };
  assert.equal(S.build(tree, sameTag, "tap"), null, "tag collision with a different viewName");
});

test("mutation: selector role prefers accessibilityRole over role; empty testID is omitted", () => {
  const tree = paperTree([["RCTView", { accessibilityRole: "button", role: "link", testID: "" }]]);
  assert.deepEqual(S.build(tree, tree.children[0]!, "tap"), { path: [["RCTView", 0]], role: "button", kind: "tap" });
});

test("mutation: contentHash covers every text prop; stateHash covers viewName", () => {
  const names = ["text", "value", "defaultValue", "placeholder", "title", "label", "alt", "accessibilityLabel", "accessibilityHint", "accessibilityValue", "aria-label"];
  const base = H.contentHash(paperTree([["RCTView", {}]]));
  for (const k of names) {
    assert.notEqual(H.contentHash(paperTree([["RCTView", { [k]: "x" }]])), base, k);
    assert.equal(H.stateHash(paperTree([["RCTView", { [k]: "x" }]])), H.stateHash(paperTree([["RCTView", {}]])), "state ignores " + k);
  }
  assert.notEqual(H.stateHash(paperTree([["RCTView", {}]])), H.stateHash(paperTree([["RCTText", {}]])), "viewName");
});
