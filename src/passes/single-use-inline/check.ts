// single-use-inline checker -- design single-use-register-inliner section 4
// (expression-only class).
//
// (1) Re-derivation from `before` alone: `foldAll(before)` equals `after`
//     (every site re-classified by `classifySite`, never trusted from the
//     match).
// (2) Per changed constructor, independently of the matcher:
//     the effect sequence is equal up to the callee shapes it may change
//     (`effectsOf`); a read before its def shows as `exposed` below; the liveness oracle reports no `exposed` / `throw-live-drop`
//     violation; the number of method-form calls (`o.m(...)`, which pass
//     `this = o`) is unchanged, so a register callee never became a method
//     call (C4: the `(0, o.m)` form is required).
//     Nothing below the top-level list changed (`nestedShape`).
// (3) No new free name, and the result parses.
import type { Expr, Stmt } from "../ast.ts";
import { edit, effectSequence, freeNames, isRegisterName, mapStmts, parses, walk } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { foldAll, isLocal } from "./match.ts";

type ClassExpr = Extract<Expr, { k: "class" }>;

const ctorBody = (cls: ClassExpr): readonly Stmt[] | null => {
  const m = cls.members.find((x) => x.kind === "method" && !x.static && x.key.k === "ident" && x.key.name === "constructor");
  return m !== undefined && m.value !== null && m.value.k === "func" ? m.value.body : null;
};

/** Calls whose callee is a bare member read: they pass the object as `this`. */
export function methodCalls(stmts: readonly Stmt[]): number {
  let n = 0;
  walk(stmts, {
    expr: (e) => {
      if ((e.k === "call" || e.k === "optcall") && (e.callee.k === "member" || e.callee.k === "optmember")) n++;
      else if (e.k === "tagged" && (e.tag.k === "member" || e.tag.k === "optmember")) n++;
    },
  });
  return n;
}

/** `before` and `after` with every uncaptured, non-register constructor
 *  local of `before` alpha-renamed to a fresh register name (the same map
 *  for both). The constructor ran var-naming as its own function first, so
 *  a register may already print as `X`; `effectSequence` would count a
 *  store to `X` as a visible effect. A local no closure names is exactly as
 *  unobservable as a register, so the renaming is sound for the check. */
export function asRegisters(before: readonly Stmt[], after: readonly Stmt[]): readonly [readonly Stmt[], readonly Stmt[]] {
  const map = new Map<string, string>();
  for (const s of before) {
    const names = s.k === "decl" ? s.names : s.k === "init" ? [s.name] : [];
    for (const n of names) if (!isRegisterName(n) && !map.has(n) && isLocal(before, n)) map.set(n, `r${900000 + map.size}`);
  }
  if (map.size === 0) return [before, after];
  const ren = (n: string): string => map.get(n) ?? n;
  const go = (l: readonly Stmt[]): readonly Stmt[] =>
    mapStmts(l, (s) => (s.k === "decl" ? { ...s, names: s.names.map(ren) } : s.k === "init" ? { ...s, name: ren(s.name) } : s), (e) => (e.k === "ident" && e.global !== true && e.env !== true && map.has(e.name) ? { ...e, name: ren(e.name) } : e));
  return [go(before), go(after)];
}

/** `effectSequence` with the callee shapes this rung may legitimately
 *  change folded together: a `new` ignores its callee's base (`new rX()` ==
 *  `new o.C()`), and a call's callee is only "method" (a member read, which
 *  binds `this`) or "value" (anything else: `rX(...)`, `f(...)`,
 *  `(0, o.m)(...)`). Method-ness must not change (C4). */
export function effectsOf(stmts: readonly Stmt[]): readonly unknown[] {
  return effectSequence(stmts).map((e) => {
    if (e.k === "new") return { ...e, callee: "*" };
    if (e.k === "call" && !e.callee.startsWith("<")) return { ...e, callee: e.callee.startsWith("member") ? "method" : "value" };
    return e;
  });
}

/** The compound statements of a body (anything owning a statement list),
 *  with an `if` test / `switch` discriminant blanked: v1 only rewrites the
 *  constructor's top-level list, where no exception handler can see a
 *  register, so the checker pins that nothing below it changed. */
export function nestedShape(stmts: readonly Stmt[]): string {
  return JSON.stringify(stmts.flatMap((s): unknown[] => {
    if (s.k === "if") return [{ ...s, test: null }];
    if (s.k === "switch") return [{ ...s, disc: null }];
    return s.k === "expr" || s.k === "init" || s.k === "decl" || s.k === "return" || s.k === "throw" || s.k === "comment" || s.k === "directive" ? [] : [s];
  }));
}

/** Per name: identifier occurrences and store targets (assign / init /
 *  incdec), by a plain walk that shares nothing with the matcher's
 *  substitution. A fold only deletes a store and moves its value into the
 *  value's one read, so no name may gain an occurrence or a store (B1: an
 *  overwrite `rX = f(rX)` rewritten to `E = f(E)` gains a store of `E`). */
export function nameCounts(stmts: readonly Stmt[]): Map<string, { occ: number; writes: number }> {
  const m = new Map<string, { occ: number; writes: number }>();
  const at = (n: string): { occ: number; writes: number } => {
    let c = m.get(n);
    if (c === undefined) m.set(n, (c = { occ: 0, writes: 0 }));
    return c;
  };
  walk(stmts, {
    stmt: (s) => { if (s.k === "init") at(s.name).writes++; },
    expr: (e) => {
      if (e.k === "ident") at(e.name).occ++;
      else if (e.k === "assign" && e.target.k === "ident") at(e.target.name).writes++;
      else if (e.k === "cond" && e.incdec !== undefined && e.test.k === "ident") at(e.test.name).writes++;
    },
  });
  return m;
}

/** The independent obligations of one rewritten constructor body. */
export function checkBody(before0: readonly Stmt[], after0: readonly Stmt[]): string | null {
  if (nestedShape(before0) !== nestedShape(after0)) return "single-use-inline: changed a nested statement list (v1 rewrites the top-level list only)";
  const cb = nameCounts(before0);
  for (const [n, a] of nameCounts(after0)) {
    const b = cb.get(n) ?? { occ: 0, writes: 0 };
    if (a.writes > b.writes) return `single-use-inline: ${n} gained a write`;
    if (a.occ > b.occ) return `single-use-inline: ${n} is read more often`;
  }
  const [before, after] = asRegisters(before0, after0);
  if (methodCalls(after) !== methodCalls(before)) return "single-use-inline: a register callee became a method call (this would be bound)";
  if (JSON.stringify(effectsOf(before)) !== JSON.stringify(effectsOf(after))) return "single-use-inline: the rewrite changed the observable effect sequence";
  const bad = edit(before, before, after).filter((v) => v.kind === "exposed" || v.kind === "throw-live-drop");
  if (bad.length > 0) return `single-use-inline: liveness ${bad[0]!.kind} on ${bad[0]!.reg}`;
  return null;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], _ctx: PassContext): CheckResult {
  const rebuilt = foldAll(before);
  if (rebuilt.folded.length === 0) return { ok: false, reason: "single-use-inline produced no constructor to re-derive" };
  if (JSON.stringify(rebuilt.after) !== JSON.stringify(after)) return { ok: false, reason: "single-use-inline rewrote the site differently from its own re-derivation" };
  for (const p of rebuilt.pairs) {
    const b = ctorBody(p.before);
    const a = ctorBody(p.after);
    if (b === null || a === null) return { ok: false, reason: "single-use-inline changed a class without a constructor" };
    const bad = checkBody(b, a);
    if (bad !== null) return { ok: false, reason: bad };
  }
  const beforeFree = freeNames(before);
  for (const name of freeNames(after)) if (!beforeFree.has(name)) return { ok: false, reason: `single-use-inline introduced the free name ${name}` };
  if (!parses(after)) return { ok: false, reason: "single-use-inline produced a body that does not parse" };
  return { ok: true };
}
