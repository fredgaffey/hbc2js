// classbase-1213 (spec 24 section 12): pure helpers for lifting `no-members`
// on base classes. Hand-built AST only -- no hermesc, no VM, no decompile.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";
import type { ClassMember } from "../../../src/emit/ast.ts";
import { ownerClassOfPrivateName } from "../../../src/passes/private-fields/owner.ts";
import { isPrototypeReadResidue } from "../../../src/passes/class-recover/residue.ts";

type ClassExpr = Extract<Expr, { k: "class" }>;
const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const call = (callee: string, ...args: Expr[]): Expr => ({ k: "call", callee: id(callee), args } as Expr);
const ex = (expr: Expr): Stmt => ({ k: "expr", expr });
const set = (name: string, value: Expr): Stmt => ex({ k: "assign", target: id(name), value });
const fn = (body: Stmt[]): Expr => ({ k: "func", name: null, params: [], body } as Expr);
const method = (name: string, body: Stmt[], isStatic = false): ClassMember => ({ kind: "method", static: isStatic, computed: false, key: { k: "ident", name }, value: fn(body) });
const cls = (name: string, members: ClassMember[]): ClassExpr => ({ k: "class", name, superClass: null, members });
const install = (slot: string): Stmt => ex(call("__hbc_privAdd", { k: "this" }, id(slot), lit("0")));
const get = (slot: string): Stmt => ({ k: "return", arg: call("__hbc_privGet", { k: "this" }, id(slot)) } as Stmt);

// Fixture 81's shape after the lift: a bare base `class A` beside `class B { #x }`.
const A = cls("A", [method("constructor", [ex({ k: "assign", target: { k: "member", obj: { k: "this" }, prop: lit("base"), computed: false }, value: id("a") })])]);
const B = cls("B", [method("constructor", [install("_e0_0")]), method("x", [get("_e0_0")])]);
const frame81: Stmt[] = [set("A2", A), set("_e0_0", call("__hbc_privName", lit('"#x"'))), set("r8", B)];

test("classbase-1213: the owner of #x is the class whose constructor installs it, not the bare class beside it", () => {
  assert.deepEqual(ownerClassOfPrivateName(frame81, "_e0_0"), { owner: B });
});

test("classbase-1213: one class in the frame is returned as-is (old findClass behaviour)", () => {
  assert.deepEqual(ownerClassOfPrivateName([set("r8", B)], "_e0_9"), { owner: B });
  assert.deepEqual(ownerClassOfPrivateName([set("r0", lit("1"))], "_e0_0"), { refused: "no-class" });
});

test("classbase-1213: two owners in one frame each get their own name (fixture 890's Counter/Box)", () => {
  const C = cls("Counter", [method("constructor", [install("_e0_0")]), method("inc", [get("_e0_0")])]);
  const X = cls("Box", [method("constructor", [install("_e0_1"), install("_e0_2")]), method("v", [get("_e0_1")])]);
  const frame: Stmt[] = [set("r7", C), set("r3", X), set("Plain2", A)];
  assert.deepEqual(ownerClassOfPrivateName(frame, "_e0_0"), { owner: C });
  assert.deepEqual(ownerClassOfPrivateName(frame, "_e0_1"), { owner: X });
  assert.deepEqual(ownerClassOfPrivateName(frame, "_e0_2"), { owner: X });
});

test("classbase-1213: a slot no class mentions, or two sibling classes mention, refuses", () => {
  assert.deepEqual(ownerClassOfPrivateName(frame81, "_e0_7"), { refused: "no-owner" });
  const B2 = cls("B2", [method("constructor", []), method("peek", [get("_e0_0")])]);
  assert.deepEqual(ownerClassOfPrivateName([...frame81, set("r9", B2)], "_e0_0"), { refused: "ambiguous-owner" });
});

test("classbase-1213: an owner whose constructor never reads the slot refuses (a static private name)", () => {
  const S = cls("S", [method("constructor", []), method("peek", [get("_e0_0")], true)]);
  assert.deepEqual(ownerClassOfPrivateName([set("A2", A), set("r1", S)], "_e0_0"), { refused: "owner-without-install" });
});

test("classbase-1213: a class nested inside the owner's member does not make it ambiguous", () => {
  const inner = cls("Inner", [method("constructor", [ex(call("__hbc_privGet", id("o"), id("_e0_0")))])]);
  const outer = cls("Outer", [method("constructor", [install("_e0_0")]), method("mk", [{ k: "return", arg: inner } as Stmt])]);
  assert.deepEqual(ownerClassOfPrivateName([set("A2", A), set("r2", outer)], "_e0_0"), { owner: outer });
});

test("classbase-1213: `<ctor>.prototype;` is the register-reuse residue only on a constructor alias", () => {
  const read = (obj: Expr, prop = "prototype", computed = false): Stmt => ex({ k: "member", obj, prop: lit(prop), computed });
  const aliases = new Set(["Base2"]);
  assert.equal(isPrototypeReadResidue(read(id("Base2")), aliases), true);
  assert.equal(isPrototypeReadResidue(read(id("Other")), aliases), false);
  assert.equal(isPrototypeReadResidue(read(id("Base2"), "name"), aliases), false);
  assert.equal(isPrototypeReadResidue(read(id("Base2"), "prototype", true), aliases), false);
  assert.equal(isPrototypeReadResidue(set("r1", { k: "member", obj: id("Base2"), prop: lit("prototype"), computed: false }), aliases), false);
});
