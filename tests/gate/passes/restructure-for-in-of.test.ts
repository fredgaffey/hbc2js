// liveness-review-1214 (liveness design review B, restructure.ts): a labelled
// `break` back edge inside a for-in/for-of body must be seen and rewritten
// like any other, or a sibling back edge to the same label wraps the tail in
// `L: while (true)` and silently rebinds the hidden `break L` to "leave the
// loop" (or, alone, leaves it dangling). Hand-built tree: no compiled shape
// reaches it today (fixture 981 and the review's probes keep for-of exits
// on forward edges), so this pins the pass in isolation.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Stmt } from "../../../src/passes/ast.ts";
import { restructureSegments } from "../../../src/passes/restructure.ts";

const brk = (label: string): Stmt => ({ k: "break", label }) as Stmt;
const call = (name: string): Stmt => ({ k: "expr", expr: { k: "call", callee: { k: "ident", name }, args: [] } }) as Stmt;
const forOf = (kind: "for-of" | "for-in", body: Stmt[]): Stmt => ({ k: kind, label: null, decl: "const", left: { k: "ident", name: "x" }, right: { k: "ident", name: "xs" }, body }) as Stmt;
const iff = (then: Stmt[]): Stmt => ({ k: "if", test: { k: "ident", name: "c" }, then, else: [] }) as Stmt;

for (const kind of ["for-of", "for-in"] as const) {
  test(`restructure: a back edge inside a ${kind} body is rewritten with its siblings (liveness-review-1214)`, () => {
    const body: Stmt[] = [{ k: "labeled", label: "L0", body: [call("a")] } as Stmt, call("b"), forOf(kind, [iff([brk("L0")])]), iff([brk("L0")])];
    const r = restructureSegments(body);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const s = JSON.stringify(r.body);
    assert.ok(!s.includes(JSON.stringify(brk("L0"))), `a break L0 survived: ${s}`);
    assert.equal((s.match(/"k":"continue","label":"L0"/g) ?? []).length, 2);
  });
  test(`restructure: a lone back edge inside a ${kind} body is refused or looped, never left dangling (liveness-review-1214)`, () => {
    const body: Stmt[] = [{ k: "labeled", label: "L0", body: [call("a")] } as Stmt, forOf(kind, [iff([brk("L0")])])];
    const r = restructureSegments(body);
    assert.ok(!r.ok || r.loops === 1);
  });
}
