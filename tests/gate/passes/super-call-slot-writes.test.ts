// super-call R-SC1 evidence counts EVERY write form to the class's env slot
// (stmt-shape design review 2026-12-13, reviews A "writesAnywhere" and B
// "Problems found"). `classBindingSlots` proves a slot holds the class for
// ever by counting writes to it over the whole module; it used to count only
// `init` and plain `X = ...`, so a destructuring-pattern write or a
// for-in/for-of left side re-writing the slot left the slot looking
// once-written and the constructor's superclass read would fold to `super`.
// hermesc cannot produce such a write from source (the slot is the class's
// own immutable inner binding; `[B] = ...` / `for (B of ...)` inside the
// class body are compile errors), so these are hand-built AST units, pure,
// no Hermes VM.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";
import { classBindingSlots } from "../../../src/passes/super-call/match.ts";
import type { ClassExpr } from "../../../src/passes/super-call/match.ts";

const ident = (name: string): Expr => ({ k: "ident", name });
const store = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: ident(name), value } });

function moduleWith(): { module: readonly Stmt[]; cls: ClassExpr } {
  const cls = { k: "class", name: "Derived", superClass: ident("r5"), members: [] } as unknown as ClassExpr;
  const module: readonly Stmt[] = [store("r6", cls as unknown as Expr), store("_e0_1", ident("r6"))];
  return { module, cls };
}

test("super-call slot writes: the once-written slot is evidence (control)", () => {
  const { module, cls } = moduleWith();
  assert.deepEqual([...classBindingSlots(module, cls)], ["_e0_1"]);
});

test("super-call slot writes: a destructuring-pattern write to the slot (in a nested frame) kills the evidence", () => {
  const { module, cls } = moduleWith();
  const pattern = { k: "parr", elements: [{ k: "pel", target: { k: "pobj", props: [{ key: "a", value: { k: "pel", target: { k: "pid", name: "_e0_1" } } }] } }] };
  const destr: Stmt = { k: "expr", expr: { k: "destructure", pattern, source: ident("r9") } as unknown as Expr };
  const later: Stmt = { k: "func", name: "f", params: [], body: [destr] } as unknown as Stmt;
  assert.equal(classBindingSlots([...module, later], cls).size, 0);
});

test("super-call slot writes: a for-of left side writing the slot kills the evidence", () => {
  const { module, cls } = moduleWith();
  const loop = { k: "for-of", label: null, decl: null, left: ident("_e0_1"), right: ident("r9"), body: [] } as unknown as Stmt;
  assert.equal(classBindingSlots([...module, loop], cls).size, 0);
});

test("super-call slot writes: a for-in left side writing the slot kills the evidence", () => {
  const { module, cls } = moduleWith();
  const loop = { k: "for-in", label: null, decl: null, left: ident("_e0_1"), right: ident("r9"), body: [] } as unknown as Stmt;
  assert.equal(classBindingSlots([...module, loop], cls).size, 0);
});

test("super-call slot writes: a for-of over a plain read of the slot is not a write", () => {
  const { module, cls } = moduleWith();
  const loop = { k: "for-of", label: null, decl: "const", left: ident("x"), right: ident("_e0_1"), body: [] } as unknown as Stmt;
  assert.deepEqual([...classBindingSlots([...module, loop], cls)], ["_e0_1"]);
});
