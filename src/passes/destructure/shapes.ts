// destructure statement-shape recognisers shared by the array and object
// matchers (moved verbatim from match.ts, slice M1 of the ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { liveOnEntry } from "../ast.ts";

// ---------------------------------------------------------------------------
// Shared statement-shape recognisers.
// ---------------------------------------------------------------------------

export function isIdent(e: Expr): e is Extract<Expr, { k: "ident" }> {
  return e.k === "ident";
}
export function isUndefLit(e: Expr): boolean {
  return e.k === "lit" && e.text === "undefined";
}
/** `target = value` where `target` is a bare identifier. */
export function asIdentAssign(s: Stmt): { readonly name: string; readonly value: Expr } | null {
  if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident") return null;
  return { name: s.expr.target.name, value: s.expr.value };
}
/** `ident = undefined` — a reset. */
export function isResetStmt(s: Stmt): boolean {
  const a = asIdentAssign(s);
  return a !== null && isUndefLit(a.value);
}
/** `ident = otherIdent` — a register copy. */
export function asCopy(s: Stmt): { readonly to: string; readonly from: string } | null {
  const a = asIdentAssign(s);
  if (a === null || !isIdent(a.value)) return null;
  return { to: a.name, from: a.value.name };
}
/** `ident = call(...)`, `call.callee` an `ident`. */
export function asCallAssign(s: Stmt): { readonly to: string; readonly callee: string; readonly args: readonly Expr[] } | null {
  const a = asIdentAssign(s);
  if (a === null || a.value.k !== "call" || a.value.callee.k !== "ident") return null;
  return { to: a.name, callee: a.value.callee.name, args: a.value.args };
}
/** `ident = tmp[N]` (a destructured tuple-return read). */
export function asTupleRead(s: Stmt, tmp: string, index: 0 | 1): string | null {
  const a = asIdentAssign(s);
  if (a === null || a.value.k !== "member" || !a.value.computed || a.value.obj.k !== "ident" || a.value.obj.name !== tmp) return null;
  if (a.value.prop.k !== "lit" || a.value.prop.text !== String(index)) return null;
  return a.name;
}
/** `if (test) { break label } ` with an empty else and single-statement then. */
export function asTailBreakGuard(s: Stmt, label: string): Expr | null {
  if (s.k !== "if" || s.else.length !== 0 || s.then.length !== 1) return null;
  const br = s.then[0]!;
  if (br.k !== "break" || br.label !== label) return null;
  return s.test;
}

/** True if `reg` is not read anywhere in `list` from index `fromIdx` onward
 *  before it is next redefined (or is never redefined again at all) — i.e.
 *  the value most recently written to `reg` (just before `fromIdx`) is
 *  provably dead. Same defUse-based reasoning as the §4 precondition 7
 *  state-escapes check below, scoped to one register instead of the whole
 *  state-registers set: the load-bearing distinction (BUGS.md 2026-09-02)
 *  between a hole (§2.3, dead) and a direct-commit element whose own raw
 *  register *is* the real, later-read target (`firstTwo`'s `p`/`q`). */
export function isDeadFrom(list: readonly Stmt[], fromIdx: number, reg: string): boolean {
  // #37732: only an unconditional redefinition kills (`liveOnEntry`); the
  // first def in pre-order may sit in an `if` arm (a throwing path's scratch
  // reuse) while the normal path still reads the element's register.
  return !liveOnEntry(list.slice(fromIdx)).has(reg);
}

/** §8.10 (destr2-1213): a default lowered WITHOUT an abrupt-close try
 *  (every v84-v96 default; HBC 98+ wrap the ones that may throw) must not
 *  throw, or the recovered pattern would close the iterator where the
 *  bytecode does not. Conservative: a literal, `undefined`, `this`, or a
 *  read of a decompiler register (`rN`/`aN`, hoisted, never in TDZ). Calls,
 *  property gets, `new`, operators and every other identifier refuse. */
export function cannotThrow(e: Expr): boolean {
  if (e.k === "lit" || e.k === "this") return true;
  if (e.k !== "ident" || e.global === true) return false;
  return e.name === "undefined" || /^[ra]\d+$/.test(e.name);
}

/** Collapses the default body (between the guard and the tail `break`) into
 *  one `Expr` — the same shape `default-params`' `collapseToInit` accepts:
 *  a run of plain `expr` statements folded into a leading `seq`, the last
 *  one assigning the guarded register. */
export function collapseDefault(stmts: readonly Stmt[], rT: string): Expr | null {
  if (stmts.length === 0) return null;
  const last = stmts[stmts.length - 1]!;
  const a = asIdentAssign(last);
  if (a === null || a.name !== rT) return null;
  const lead = stmts.slice(0, -1);
  if (!lead.every((s) => s.k === "expr")) return null;
  if (lead.length === 0) return a.value;
  return { k: "seq", exprs: [...lead.map((s) => (s as Extract<Stmt, { k: "expr" }>).expr), a.value] };
}
