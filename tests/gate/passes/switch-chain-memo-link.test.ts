// Review land14 follow-up B: `compareOnlyTemp`'s answer depends on which
// compare is the chain link (only the link's own `t === d` is consumed), so
// its memo must be keyed by link as well as by store. Two links for the same
// store must not share a cached answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Stmt } from "../../../src/passes/ast.ts";
import { compareOnlyTemp } from "../../../src/passes/switch-chain/match.ts";

const id = (name: string) => ({ k: "ident" as const, name });
const lit = (text: string) => ({ k: "lit" as const, text });
const ex = (name: string): Stmt => ({ k: "expr", expr: { k: "call", callee: id(name), args: [] } });
const eq = (l: string, r: string, then: Stmt[]): Stmt => ({ k: "if", test: { k: "bin", op: "===", left: id(l), right: id(r) }, then, else: [] });

test("compareOnlyTemp: the memo does not share an answer between two links of one store", () => {
  // r2 = 1; L1: if (r2 === r1) x(); r2 = f(); L2: if (r2 === r1) y();
  // link L1: L2 reads r2 from `r2 = f()`, not the store -> compare-only.
  // link L2: L1 reads the store and is not the link -> not compare-only.
  const store: Stmt = { k: "expr", expr: { k: "assign", target: id("r2"), value: lit("1") } } as Stmt;
  const l1 = eq("r2", "r1", [ex("x")]);
  const l2 = eq("r2", "r1", [ex("y")]);
  const fnBody: Stmt[] = [store, l1, { k: "expr", expr: { k: "assign", target: id("r2"), value: { k: "call", callee: id("f"), args: [] } } } as Stmt, l2];
  assert.equal(compareOnlyTemp(fnBody, "r2", "r1", store, l1), true);
  assert.equal(compareOnlyTemp(fnBody, "r2", "r1", store, l2), false);
  // and in the other order on a fresh body
  const fnBody2 = [...fnBody];
  assert.equal(compareOnlyTemp(fnBody2, "r2", "r1", store, l2), false);
  assert.equal(compareOnlyTemp(fnBody2, "r2", "r1", store, l1), true);
});
