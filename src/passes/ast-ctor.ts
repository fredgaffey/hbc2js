// Moved from ./ast.ts (public-fields-1214, replayed onto the A4 facade split); rungs import it via ../ast.ts (D12a).
import type { Expr, Stmt } from "../emit/ast.ts";
import { walk } from "./ast-walk.ts";

// ---------------------------------------------------------------------------
// Seeded constructor define (hunt9-1214, constructs/1045) and the closed
// initialiser test (spec 24 section 1.7.2). Shared by `ctor-this` (writer),
// `private-fields` and `public-fields` (readers): passes may not import each
// other (D12a), and a reader matching through its own copy of the text would
// drift from the writer (the `newObjectParent`/`isNewObjectParentOf` rule).
// ---------------------------------------------------------------------------

type ObjectExpr = Extract<Expr, { k: "object" }>;

const objectCall = (name: string, args: readonly Expr[]): Expr => ({ k: "call", callee: { k: "member", obj: { k: "ident", name: "Object" }, prop: { k: "lit", text: name }, computed: false }, args });

/** `Object.defineProperties(this, Object.getOwnPropertyDescriptors(seed))`:
 *  `ctor-this`'s fold of a base constructor's `NewObjectWithBufferAndParent`
 *  seed onto the real `this` -- a define per key, as the VM's are. */
export function seededDefine(seed: ObjectExpr): Stmt {
  const s: Stmt = { k: "expr", expr: objectCall("defineProperties", [{ k: "this" }, objectCall("getOwnPropertyDescriptors", [seed])]) };
  SEEDED.add(s);
  return s;
}

/** Statements `seededDefine` built (review of public-fields-1214, F1): a
 *  user's own `Object.defineProperties(this, Object.getOwnPropertyDescriptors(
 *  {...}))` prints identically but is two real calls, never a seed. A rung
 *  that rebuilds the statement loses the brand, which only makes the reader
 *  more conservative. */
const SEEDED = new WeakSet<Stmt>();

/** The seed literal of a statement `seededDefine` wrote, or null. */
export function seededDefineOf(s: Stmt): ObjectExpr | null {
  if (s.k !== "expr" || !SEEDED.has(s)) return null;
  const isObjectCall = (e: Expr, name: string, n: number): e is Extract<Expr, { k: "call" }> =>
    e.k === "call" && e.args.length === n && e.callee.k === "member" && !e.callee.computed && e.callee.obj.k === "ident" && e.callee.obj.name === "Object" && e.callee.prop.k === "lit" && e.callee.prop.text === name;
  const outer = s.expr;
  if (!isObjectCall(outer, "defineProperties", 2) || outer.args[0]!.k !== "this") return null;
  const inner = outer.args[1]!;
  if (!isObjectCall(inner, "getOwnPropertyDescriptors", 1)) return null;
  const seed = inner.args[0]!;
  return seed.k === "object" ? seed : null;
}

/** Every name a constructor body binds or writes: its params, `decl`/`init`
 *  names, nested function declaration names, catch params, any assignment
 *  target, plus `arguments` (spec 24 section 1.7.2, the `local` set). */
export function ctorLocals(ctor: readonly Stmt[], params: readonly string[]): Set<string> {
  const local = new Set<string>(params);
  local.add("arguments");
  walk(ctor, {
    stmt: (t) => {
      if (t.k === "decl") for (const n of t.names) local.add(n);
      else if (t.k === "init") local.add(t.name);
      else if (t.k === "func") local.add(t.name);
      else if (t.k === "try" && t.param !== null) local.add(t.param);
    },
    expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident") local.add(e.target.name);
    },
  });
  return local;
}

/** True when moving `init` out of the constructor into a class-field
 *  initialiser cannot change what it reads: it names nothing in
 *  `ctorLocals(ctor, params)` and no `arguments` object, `super` or
 *  `new.target` (a field initialiser runs in the class scope, where a
 *  constructor register does not exist -- docs/BUGS.md 2026-11-24). */
export function closedInitialiser(init: Expr, ctor: readonly Stmt[], params: readonly string[]): boolean {
  const local = ctorLocals(ctor, params);
  let closed = true;
  walk([{ k: "expr", expr: init }], {
    expr: (e) => {
      if (e.k === "ident" && local.has(e.name)) closed = false;
      else if (e.k === "argumentsObject") closed = false;
      else if (e.k === "lit" && (e.text === "super" || e.text === "new.target")) closed = false;
    },
  });
  return closed;
}
