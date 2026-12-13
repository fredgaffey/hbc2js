// destructure matcher — docs/LOWERING-CATALOGUE.md row 22,
// docs/specs/passes/16-destructure.md §4. Site = one statement list `L`.
// Recognises the array-iterator-protocol idiom (§2.1-2.4) and the
// object-property idiom (§2.5), each as a run of *consecutive sibling*
// statements. Both scans are pure and tolerant of the register-copy
// cosmetics §2.6 documents between v94 and v99, but strict on load-bearing
// shape: any statement that does not fit the grammar stops the scan, and
// (per §4 precondition 1) an array run that started threading iterator
// state must complete or be refused whole — a partial array rewrite would
// leave the leftover elements referring to registers the rewrite deleted.
//
// v1 scope (see docs/BUGS.md): this rung recognises
// *flat* labeled blocks, PLUS one nested shape — a per-element **default**
// (§2.2): a 2-level `Lo`/`Ld` pair fused with the prologue for element 0, or
// a 3-level `Lo`/`Ld`/`Ls` chain for later elements (`parseDefaultedPrologueBlock`
// / `parseDefaultedElementBlock` below). Only the *direct-commit* variant is
// recognised (the defaulted element's own value register is the check/commit
// register with no separate staging register) — the staged-commit-plus-default
// combination §2.2 mentions (e.g. `37`'s `b = 99`) is still refused
// (`broken-threading`, since the staged head shape does not parse as a plain
// reset). Holes-by-shape (§2.3, BUGS.md 2026-09-02) are recognised at
// v84/v94/v96 via `resolvePending`'s three-way dataflow split (a commit
// header found -> real target; no header but the stage register is read
// again before redefinition -> direct-commit target; no header and the
// stage is provably dead (`isDeadFrom`) -> hole) — v98/v99 lower the same
// hole through an unhandled shape and stay refused. Array rest (§2.4)
// remains out of scope at *every* version — measured to be structurally
// unreachable (the append loop's own `try`/`catch` is inherent to the
// lowering, not a top-level-only artifact), see §8 Q1 and
// `docs/lowering/destructuring.md`. A **nested compound pattern as an array
// element** (`[a = 1, [b = 2]] = xs`, `[{x = 3}] = ys`) is likewise out of
// scope at every version, for the same reason as rest: `ArrayElement.target`
// is never a recursive `Pattern` in this file, but measured directly
// (BUGS.md 2026-09-02 follow-up, 2026-09-05, `70-destructure-nested-default`)
// this is structurally unreachable anyway — as soon as an array element is
// itself a compound pattern, Hermes wraps the whole site in the same
// `__pc`-tracked region rest uses (even with zero defaults present, even in
// a parameter-default position), so precondition 6 (`pc-tracked-region`)
// already refuses it before any nested-target code path would run. Object
// patterns support plain reads, defaulted properties (including
// nested-pattern defaults one level via `target` recursion is NOT
// implemented — a nested object/array target is refused,
// `non-register-target`) and the 3-argument rest form.
import type { Expr, Pattern, PatternElement, Stmt } from "../ast.ts";
import { continuationAfter, defUse, exceptionLiveRegisters, identUses, isRegisterName, liveOnEntry, mapStmts, walk } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";

export type RefuseReason = "broken-threading" | "not-undefined-guard" | "non-register-target" | "default-reads-body-state" | "label-escape" | "pc-tracked-region" | "state-escapes" | "close-shape" | "source-clobbered" | "rest-exclusion-shape" | "plain-reads-only";

// ---------------------------------------------------------------------------
// Shared statement-shape recognisers.
// ---------------------------------------------------------------------------

function isIdent(e: Expr): e is Extract<Expr, { k: "ident" }> {
  return e.k === "ident";
}
function isUndefLit(e: Expr): boolean {
  return e.k === "lit" && e.text === "undefined";
}
/** `target = value` where `target` is a bare identifier. */
function asIdentAssign(s: Stmt): { readonly name: string; readonly value: Expr } | null {
  if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident") return null;
  return { name: s.expr.target.name, value: s.expr.value };
}
/** `ident = undefined` — a reset. */
function isResetStmt(s: Stmt): boolean {
  const a = asIdentAssign(s);
  return a !== null && isUndefLit(a.value);
}
/** `ident = otherIdent` — a register copy. */
function asCopy(s: Stmt): { readonly to: string; readonly from: string } | null {
  const a = asIdentAssign(s);
  if (a === null || !isIdent(a.value)) return null;
  return { to: a.name, from: a.value.name };
}
/** `ident = call(...)`, `call.callee` an `ident`. */
function asCallAssign(s: Stmt): { readonly to: string; readonly callee: string; readonly args: readonly Expr[] } | null {
  const a = asIdentAssign(s);
  if (a === null || a.value.k !== "call" || a.value.callee.k !== "ident") return null;
  return { to: a.name, callee: a.value.callee.name, args: a.value.args };
}
/** `ident = tmp[N]` (a destructured tuple-return read). */
function asTupleRead(s: Stmt, tmp: string, index: 0 | 1): string | null {
  const a = asIdentAssign(s);
  if (a === null || a.value.k !== "member" || !a.value.computed || a.value.obj.k !== "ident" || a.value.obj.name !== tmp) return null;
  if (a.value.prop.k !== "lit" || a.value.prop.text !== String(index)) return null;
  return a.name;
}
/** `if (test) { break label } ` with an empty else and single-statement then. */
function asTailBreakGuard(s: Stmt, label: string): Expr | null {
  if (s.k !== "if" || s.else.length !== 0 || s.then.length !== 1) return null;
  const br = s.then[0]!;
  if (br.k !== "break" || br.label !== label) return null;
  return s.test;
}

// ---------------------------------------------------------------------------
// A — array pattern.
// ---------------------------------------------------------------------------

interface ArrayElement {
  /** Present iff this is a hole (§2.3, BUGS.md 2026-09-02) — an elided
   *  position (`[a, , c]`'s middle slot): the iterator was still advanced
   *  (an observable step happened) but nothing was ever bound to it, and
   *  `target`/`init` are absent. */
  readonly hole?: true;
  readonly target?: string; // absent iff `hole`
  readonly init?: Expr; // §2.2: a per-element default, direct-commit only
  /** §2.4/§8.1: the trailing `...target` rest element. */
  readonly rest?: true;
}

export interface ArrayPatternSite {
  readonly kind: "array";
  readonly startIndex: number;
  /** Index one past the last consumed statement (the close block, if any). */
  readonly endIndex: number;
  readonly source: Expr;
  readonly elements: readonly ArrayElement[];
  readonly rIter: string;
  readonly rNextFn: string;
  /** Sweep 2026-11-29 `:copy` sentinel: undefined-sentinel registers whose
   *  only write (hermesc's `LoadConstUndefined`, hoisted into the run) the
   *  rewrite deletes although code outside the run still reads them. The
   *  writer re-emits `u = undefined` for each, just before the pattern. */
  readonly restore: readonly string[];
  /** §8.7: stage registers a header copied into a captured slot (`_e0_0 =
   *  r7`) and that code after the run still reads. The slot is written
   *  nowhere else in the function, so the writer re-emits `r7 = _e0_0` just
   *  after the pattern. Absent when empty. */
  readonly copies?: readonly StageCopy[];
  /** §8.3: statements the anchor block ran before `__hbc_iterBegin`
   *  (unrelated loads, TDZ checks) — peeled out of the label verbatim; the
   *  writer re-emits them, in order, before the pattern. */
  readonly lead?: readonly Stmt[];
  /** §8.11: the run's tries share the close tail after the labelled block
   *  at this index of the matched list; indices above are into
   *  `inlineSharedTail(list, shared).list`, which the writer rewrites. */
  readonly shared?: number;
}

/** Consumes the shared "iterNext -> value, new-iterator -> done" tail that
 *  both the prologue block and every later element block end with, starting
 *  at `body[i]`. Returns the raw value register, the final done register
 *  (after any copy-chain re-threading), and the next index — or `null` if
 *  the shape does not match. `rIter`/`rNextFn` are the tracked state
 *  registers; `u` is the tracked undefined-sentinel expression (a register
 *  name or `undefined` literal) once known, or `null` before the first
 *  `=== u` comparison establishes it. */
interface TailResult {
  /** `null` iff the step's value was discarded outright (`__t[0];`, the
   *  v98/v99 hole lowering — only accepted when `allowDiscard`). */
  readonly value: string | null;
  /** Index of the value read inside the parsed body. */
  readonly valueAt: number;
  /** Every register name so far observed to hold the same done-flag value
   *  as the comparison that established it (§2.6: v99 often re-threads the
   *  flag through one or more plain copies before *and* after the guard
   *  that actually tests it) — a *set*, not one name, because a later
   *  consumer (this block's own second guard, or the next block's early
   *  guard) may legally test any name in it, not only the latest. */
  readonly doneSet: ReadonlySet<string>;
  readonly rIterNew: string;
  readonly u: Expr;
  readonly next: number;
}
function skipResets(body: readonly Stmt[], i: number): number {
  let j = i;
  while (j < body.length && isResetStmt(body[j]!)) j++;
  return j;
}
/** Consumes a run of `to = from` register copies starting at `i`, growing
 *  `set` with `to` whenever `from` is already a member — so the set becomes
 *  the full equivalence class of names holding the same value, in whatever
 *  order they were introduced. Copies whose `from` is not (yet) a member are
 *  left unconsumed (`j` stops there): they belong to a *different* value
 *  (e.g. the un-related prologue constant `default-params`' own scan calls
 *  out), not this one. */
function growEquivSet(body: readonly Stmt[], i: number, set: Set<string>): number {
  let j = i;
  for (;;) {
    const c = asCopy(body[j]!);
    if (c === null || !set.has(c.from)) break;
    set.add(c.to);
    j++;
  }
  return j;
}
/** Shallow structural equality for the two shapes `u` ever takes (a
 *  register name, or the literal `undefined`) — used to require a defaulted
 *  element's own `!== U` guard to test the *same* sentinel the iterator
 *  loop's done-check established, not a coincidentally-named lookalike. */
function exprEq(a: Expr, b: Expr): boolean {
  if (a.k !== b.k) return false;
  if (a.k === "ident" && b.k === "ident") return a.name === b.name;
  if (a.k === "lit" && b.k === "lit") return a.text === b.text;
  return false;
}

/** Removes every `to = from` copy in `stmts` whose `from` is already a
 *  member of `set` (adding `to` to `set`, whether or not it was already a
 *  member — a copy that re-affirms an existing equivalence, like `37`'s
 *  `r4 = r3; r3 = r4;` double-copy, is exactly as much plumbing as one that
 *  grows the set), wherever in `stmts` it occurs and in any order — the
 *  register-copy cosmetics §2.6 documents are not always adjacent to the
 *  comparison that produced them once a default's own tail is involved
 *  (`sumPair`'s v96 build emits the default assignment *before* its trailing
 *  flag copy; v94/v84/v96(other block) emit it after). Iterates to a fixed
 *  point since a copy's `from` may itself only become known via an earlier
 *  copy removed in a prior pass. Returns the remaining statements in their
 *  original relative order; mutates `set` in place. */
function stripFlagCopies(stmts: readonly Stmt[], set: Set<string>): readonly Stmt[] {
  let remaining = stmts.slice();
  for (;;) {
    const idx = remaining.findIndex((s) => {
      const c = asCopy(s);
      return c !== null && set.has(c.from);
    });
    if (idx === -1) break;
    const c = asCopy(remaining[idx]!)!;
    set.add(c.to);
    remaining = [...remaining.slice(0, idx), ...remaining.slice(idx + 1)];
  }
  return remaining;
}

function resolveViaSet(name: string, set: ReadonlySet<string>, body: readonly Stmt[], from: number, to: number): boolean {
  if (set.has(name)) return true;
  // `name` might be defined by a copy *inside* [from,to) that the caller
  // hasn't consumed yet (order independence isn't needed here — the shapes
  // observed always compare the freshly-read value directly).
  void body;
  void from;
  void to;
  return false;
}

function asDiscardedTupleRead(s: Stmt | undefined, tmp: string): boolean {
  if (s === undefined || s.k !== "expr") return false;
  const e = s.expr;
  return e.k === "member" && e.computed && e.obj.k === "ident" && e.obj.name === tmp && e.prop.k === "lit" && e.prop.text === "0";
}
function parseTail(body: readonly Stmt[], i0: number, rIter: string, rNextFn: string, allowDiscard = false): TailResult | null {
  let i = skipResets(body, i0);
  // §8.2: hermesc may copy the next-method register into a scratch register
  // for exactly this one step (`rX = rNext; __t = iterNext(rIter, rX)`).
  // The copy is a pure register move read only by the step; the caller adds
  // `rX` to its state-escapes set (`nextFnAliases`).
  const alias = body[i] === undefined ? null : asCopy(body[i]!);
  let stepNext = rNextFn;
  if (alias !== null && alias.from === rNextFn && isRegisterName(alias.to) && alias.to !== rIter && alias.to !== rNextFn) {
    stepNext = alias.to;
    i++;
  }
  const step = asCallAssign(body[i]!);
  if (step === null || step.callee !== "__hbc_iterNext") return null;
  if (step.args.length !== 2 || !isIdent(step.args[0]!) || !isIdent(step.args[1]!)) return null;
  if (step.args[0]!.name !== rIter || step.args[1]!.name !== stepNext) return null; // broken-threading
  const tmp = step.to;
  i++;
  const valueAt = i;
  const value = asTupleRead(body[i]!, tmp, 0);
  if (value === null && !(allowDiscard && asDiscardedTupleRead(body[i], tmp))) return null;
  i++;
  const rIterNew = asTupleRead(body[i]!, tmp, 1);
  if (rIterNew === null) return null;
  i++;
  i = skipResets(body, i);
  const iterEquiv = new Set<string>([rIterNew]);
  i = growEquivSet(body, i, iterEquiv);
  // v98/v99 may hoist the sentinel's own `u = undefined` between the
  // iterator copy and the comparison (destr-1130, `twoHoles`); a reset of an
  // iterator alias drops it from the class.
  for (; i < body.length && isResetStmt(body[i]!); i++) iterEquiv.delete(asIdentAssign(body[i]!)!.name);
  i = growEquivSet(body, i, iterEquiv);
  // The comparison: `doneRaw = <lhs> === <u>` where `<lhs>` is (an
  // equivalent copy of) the freshly-read `rIterNew`.
  const cmpAssign = asIdentAssign(body[i]!);
  if (cmpAssign === null || cmpAssign.value.k !== "bin" || cmpAssign.value.op !== "===") return null;
  const lhs = cmpAssign.value.left;
  if (!isIdent(lhs) || !resolveViaSet(lhs.name, iterEquiv, body, i0, i)) return null;
  const u = cmpAssign.value.right;
  i++;
  const doneSet = new Set<string>([cmpAssign.name]);
  i = skipResets(body, i);
  i = growEquivSet(body, i, doneSet);
  return { value, valueAt, doneSet, rIterNew, u, next: i };
}

/** Parses one non-prologue element block's body from its start: an optional
 *  staged-commit head, the early-done guard, the shared tail, the second
 *  guard, and the commit/stage statement. `prevDone` is the tracked
 *  done-flag register from the previous block; `prevStage` is the previous
 *  block's raw tail-target register, consumed here if this block opens with
 *  `real = prevStage; prevStage = undefined;`. Returns the resolved real
 *  target for the *previous* element (only meaningful when `prevStage` was
 *  actually staged), this block's own raw tail target, the new done
 *  register, and the sentinel `u`. */
interface ElementResult {
  readonly resolvedPrevTarget: string | null;
  readonly rawTarget: string;
  readonly doneSet: ReadonlySet<string>;
  readonly rIterNew: string;
  readonly u: Expr;
  readonly init?: Expr;
}
function parseElementBlock(body: readonly Stmt[], label: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>, prevStage: string): ElementResult | null {
  let i = 0;
  let resolvedPrevTarget: string | null = null;
  const head = asIdentAssign(body[0]!);
  if (head !== null && isIdent(head.value) && head.value.name === prevStage && isResetStmt(body[1] ?? { k: "comment", text: "" })) {
    resolvedPrevTarget = head.name;
    i = 2;
  }
  i = skipResets(body, i);
  // A leading flag-copy before the early guard (`r7 = r2; if (r7) break …`,
  // measured on `65-destructure-hole-rest`'s `skipMiddle` at v84/94/96 — the
  // presence of a hole shifts register allocation enough to introduce this
  // copy where the previously-measured fixtures never needed one) is the
  // same §2.6 cosmetic `growEquivSet` already tolerates after a comparison;
  // tolerate it here too, against a local copy so `prevDone` itself is
  // never mutated.
  const prevDoneLocal = new Set(prevDone);
  i = growEquivSet(body, i, prevDoneLocal);
  const guard = asTailBreakGuard(body[i]!, label);
  if (guard === null || !isIdent(guard) || !prevDoneLocal.has(guard.name)) return null; // broken-threading
  i++;
  const tail = parseTail(body, i, rIter, rNextFn);
  if (tail === null) return null;
  i = tail.next;
  const doneSet = new Set(tail.doneSet);
  i = skipResets(body, i);
  const guard2 = asTailBreakGuard(body[i]!, label);
  if (guard2 === null || !isIdent(guard2) || !doneSet.has(guard2.name)) return null;
  i++;
  const commit = asIdentAssign(body[i]!);
  if (commit === null || !isIdent(commit.value) || commit.value.name !== tail.value) return null;
  const rawTarget = commit.name;
  i++;
  // Trailing flag re-threads (grow the equivalence set further so the
  // *next* block's early guard can test whichever name it used), then the
  // tail break.
  i = growEquivSet(body, i, doneSet);
  const brk = body[i];
  if (brk === undefined || brk.k !== "break" || brk.label !== label) return null;
  if (i + 1 !== body.length) return null; // nothing may follow the tail break
  return { resolvedPrevTarget, rawTarget, doneSet, rIterNew: tail.rIterNew, u: tail.u };
}

/** Parses the prologue block (element 0, fused with `__hbc_iterBegin`). */
function parsePrologueBlock(body: readonly Stmt[], label: string): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly source: Expr; readonly rIter: string; readonly rNextFn: string }) | null {
  let i = skipResets(body, 0);
  const begin = asCallAssign(body[i]!);
  if (begin === null || begin.callee !== "__hbc_iterBegin" || begin.args.length !== 1) return null;
  const source = begin.args[0]!;
  const tmp = begin.to;
  i++;
  const rIter0 = asTupleRead(body[i]!, tmp, 0);
  if (rIter0 === null) return null;
  i++;
  const rNextFn = asTupleRead(body[i]!, tmp, 1);
  if (rNextFn === null) return null;
  i++;
  const tail = parseTail(body, i, rIter0, rNextFn);
  if (tail === null) return null;
  i = tail.next;
  const doneSet = new Set(tail.doneSet);
  i = skipResets(body, i);
  const guard = asTailBreakGuard(body[i]!, label);
  if (guard === null || !isIdent(guard) || !doneSet.has(guard.name)) return null;
  i++;
  const commit = asIdentAssign(body[i]!);
  if (commit === null || !isIdent(commit.value) || commit.value.name !== tail.value) return null;
  const rawTarget = commit.name;
  i++;
  i = growEquivSet(body, i, doneSet);
  const brk = body[i];
  if (brk === undefined || brk.k !== "break" || brk.label !== label) return null;
  if (i + 1 !== body.length) return null;
  return { source, rIter: rIter0, rNextFn, rawTarget, doneSet, rIterNew: tail.rIterNew, u: tail.u };
}

/** §2.2, element 0 (fused with the prologue): a defaulted array element
 *  nests one label deeper than `parsePrologueBlock`'s plain shape. Two
 *  levels only — `Lo` (outer, the "keep" target) wraps a single `Ld` block
 *  that does `__hbc_iterBegin` + the first `iterNext` step, checks done
 *  (falling through to `Lo`'s own default tail on done, `break Ld`/self)
 *  then checks the stepped value against the sentinel (`break Lo`/outer when
 *  present — "keep"). There is no separate `Ls`: element 0 has no earlier
 *  element to early-skip for, so the roles `parseDefaultedElementBlock`
 *  splits across `Ld`/`Ls` collapse into one block here. */
function parseDefaultedPrologueBlock(body: readonly Stmt[], outerLabel: string): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly source: Expr; readonly rIter: string; readonly rNextFn: string; readonly init: Expr }) | null {
  if (body.length < 2) return null;
  const ldStmt = body[0];
  if (ldStmt === undefined || ldStmt.k !== "labeled") return null;
  const ldBody = ldStmt.body;
  // A leading alias copy (`r4 = r0;`, `sumPair`'s own source register handed
  // to `__hbc_iterBegin` via a copy rather than directly) is deleted along
  // with the rest of the matched run, so the copy's *target* register
  // (`r4`) must not survive into the written pattern's `source` — chase the
  // chain back to the earliest register the copies alias, exactly the
  // register the pattern is actually being assigned from.
  const aliasOf = new Map<string, string>();
  let i = 0;
  for (;;) {
    const c = asCopy(ldBody[i] ?? { k: "comment", text: "" });
    if (c === null) break;
    aliasOf.set(c.to, aliasOf.get(c.from) ?? c.from);
    i++;
  }
  i = skipResets(ldBody, i);
  const begin = asCallAssign(ldBody[i]!);
  if (begin === null || begin.callee !== "__hbc_iterBegin" || begin.args.length !== 1) return null;
  const rawSource = begin.args[0]!;
  const source: Expr = isIdent(rawSource) && aliasOf.has(rawSource.name) ? { k: "ident", name: aliasOf.get(rawSource.name)! } : rawSource;
  const tmp = begin.to;
  i++;
  const rIter0 = asTupleRead(ldBody[i]!, tmp, 0);
  if (rIter0 === null) return null;
  i++;
  const rNextFn = asTupleRead(ldBody[i]!, tmp, 1);
  if (rNextFn === null) return null;
  i++;
  const tail = parseTail(ldBody, i, rIter0, rNextFn);
  if (tail === null) return null;
  i = tail.next;
  const doneSet = new Set(tail.doneSet);
  const guard1 = asTailBreakGuard(ldBody[i]!, ldStmt.label);
  if (guard1 === null || !isIdent(guard1) || !doneSet.has(guard1.name)) return null; // broken-threading
  i++;
  const guard2Stmt = ldBody[i];
  const guard2 = guard2Stmt === undefined ? null : asTailBreakGuard(guard2Stmt, outerLabel);
  if (guard2 === null || guard2.k !== "bin" || guard2.op !== "!==" || !isIdent(guard2.left) || guard2.left.name !== tail.value || !exprEq(guard2.right, tail.u)) return null; // not-undefined-guard
  i++;
  const finalLd = ldBody[i];
  if (finalLd === undefined || finalLd.k !== "break" || finalLd.label !== ldStmt.label) return null;
  if (i + 1 !== ldBody.length) return null;
  // `Lo`'s own tail: flag-copy plumbing plus the default assignment, ending
  // in `break Lo`.
  const loTail = body.slice(1);
  const stripped = stripFlagCopies(loTail, doneSet);
  const finalLo = stripped[stripped.length - 1];
  if (finalLo === undefined || finalLo.k !== "break" || finalLo.label !== outerLabel) return null;
  const init = collapseDefault(stripped.slice(0, -1), tail.value);
  if (init === null || !cannotThrow(init)) return null; // §8.10: default-may-throw
  return { source, rIter: rIter0, rNextFn, rawTarget: tail.value, doneSet, rIterNew: tail.rIterNew, u: tail.u, init };
}

/** §2.2, a later (non-first) defaulted element: three nested labels. `Ls`
 *  (innermost) early-skips the step entirely when the *previous* element was
 *  already done (`break Ls`/self, landing on `Ld`'s own value-check with the
 *  element's target still reset to `undefined`) or performs the step and,
 *  if now done, jumps straight past the value-check to the default
 *  (`break Ld`); otherwise falls through (`break Ls`/self, unconditional).
 *  `Ld`'s own tail is the "!== U" value-check (`break Lo`/outer to keep the
 *  stepped value) with an unconditional `break Ld`/self fallthrough to the
 *  default on `Lo`'s own tail. Direct-commit only — see the file banner. */
function parseDefaultedElementBlock(body: readonly Stmt[], outerLabel: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly init: Expr }) | null {
  if (body.length < 2) return null;
  const ldStmt = body[0];
  if (ldStmt === undefined || ldStmt.k !== "labeled") return null;
  const ldBody = ldStmt.body;
  if (ldBody.length < 1) return null;
  const lsStmt = ldBody[0];
  if (lsStmt === undefined || lsStmt.k !== "labeled") return null;
  const lsBody = lsStmt.body;
  let i = skipResets(lsBody, 0);
  const guard1 = asTailBreakGuard(lsBody[i]!, lsStmt.label);
  if (guard1 === null || !isIdent(guard1) || !prevDone.has(guard1.name)) return null; // broken-threading
  i++;
  const tail = parseTail(lsBody, i, rIter, rNextFn);
  if (tail === null) return null;
  i = tail.next;
  const doneSet = new Set(tail.doneSet);
  const guard2 = asTailBreakGuard(lsBody[i]!, ldStmt.label);
  if (guard2 === null || !isIdent(guard2) || !doneSet.has(guard2.name)) return null;
  i++;
  const finalLs = lsBody[i];
  if (finalLs === undefined || finalLs.k !== "break" || finalLs.label !== lsStmt.label) return null;
  if (i + 1 !== lsBody.length) return null;

  const ldTail = ldBody.slice(1);
  const strippedLd = stripFlagCopies(ldTail, doneSet);
  if (strippedLd.length !== 2) return null;
  const valueGuard = asTailBreakGuard(strippedLd[0]!, outerLabel);
  if (valueGuard === null || valueGuard.k !== "bin" || valueGuard.op !== "!==" || !isIdent(valueGuard.left) || valueGuard.left.name !== tail.value || !exprEq(valueGuard.right, tail.u)) return null; // not-undefined-guard
  const finalLd = strippedLd[1]!;
  if (finalLd.k !== "break" || finalLd.label !== ldStmt.label) return null;

  const loTail = body.slice(1);
  const strippedLo = stripFlagCopies(loTail, doneSet);
  const finalLo = strippedLo[strippedLo.length - 1];
  if (finalLo === undefined || finalLo.k !== "break" || finalLo.label !== outerLabel) return null;
  const init = collapseDefault(strippedLo.slice(0, -1), tail.value);
  if (init === null || !cannotThrow(init)) return null; // §8.10: default-may-throw

  return { rawTarget: tail.value, doneSet, rIterNew: tail.rIterNew, u: tail.u, init };
}

/** `Lc: { [target = prevStage;] if (doneFinal) { break Lc } __hbc_iterClose(rIter,
 *  false); break Lc }`. The optional leading commit (measured on
 *  `65-destructure-hole-rest`'s `skipMiddle`/`skipFirst`, BUGS.md
 *  2026-09-02): when the pattern's last position uses the staged-commit
 *  style §2.1(b) describes for an *inner* element, the close block is
 *  "block N" and carries that position's commit at its own head, exactly
 *  like any other element block would — this was previously unhandled
 *  (`firstTwo`'s last element always committed directly, so no fixture
 *  needed it until this rung's hole/rest measurement). Returns the resolved
 *  name if a commit header was found, `null` otherwise (meaning `prevStage`
 *  itself is either already the real target, or a hole — the caller
 *  disambiguates via `resolvePending`). */
/** destr-1130, §2.3 at v98/v99: a hole is its own block that steps the
 *  iterator and never stages the value — `[flag copies]; if (done) break L;
 *  __t = __hbc_iterNext(it, next); __t[0]; it = __t[1]; [it copies];
 *  done' = it === u; [flag copies]; break L;`. The value read is either a
 *  bare discarded `__t[0];` or a write to a register that is provably dead
 *  (`after` = the statements following this block in its list). */
function parseHoleBlock(body: readonly Stmt[], label: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>, after: readonly Stmt[]): { readonly doneSet: ReadonlySet<string>; readonly u: Expr } | null {
  const prevDoneLocal = new Set(prevDone);
  let i = skipResets(body, 0);
  i = growEquivSet(body, i, prevDoneLocal);
  const guard = asTailBreakGuard(body[i] ?? { k: "comment", text: "" }, label);
  if (guard === null || !isIdent(guard) || !prevDoneLocal.has(guard.name)) return null;
  i++;
  const tail = parseTail(body, i, rIter, rNextFn, true);
  if (tail === null || tail.rIterNew !== rIter) return null;
  const doneSet = new Set(tail.doneSet);
  i = growEquivSet(body, tail.next, doneSet);
  const brk = body[i];
  if (brk === undefined || brk.k !== "break" || brk.label !== label || i + 1 !== body.length) return null;
  if (tail.value !== null && !isDeadFrom([...body.slice(tail.valueAt + 1), ...after], 0, tail.value)) return null;
  return { doneSet, u: tail.u };
}

/** destr-1130, §2.3 at v98/v99: a *leading* hole (`[, b] = xs`) fuses into
 *  the prologue — `__hbc_iterBegin`, a discarded first step, then element
 *  1's whole element-block body (early guard, step, guard, commit) inside
 *  the same labeled block. */
function parseHolePrologueBlock(body: readonly Stmt[], label: string, after: readonly Stmt[]): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly source: Expr; readonly rIter: string; readonly rNextFn: string; readonly u0: Expr; readonly secondHole?: true }) | null {
  let i = skipResets(body, 0);
  const begin = asCallAssign(body[i]!);
  if (begin === null || begin.callee !== "__hbc_iterBegin" || begin.args.length !== 1) return null;
  const tmp = begin.to;
  const rIter0 = asTupleRead(body[i + 1] ?? { k: "comment", text: "" }, tmp, 0);
  const rNextFn = asTupleRead(body[i + 2] ?? { k: "comment", text: "" }, tmp, 1);
  if (rIter0 === null || rNextFn === null) return null;
  i += 3;
  const tail = parseTail(body, i, rIter0, rNextFn, true);
  if (tail === null || tail.rIterNew !== rIter0) return null;
  const rest = body.slice(tail.next);
  if (tail.value !== null && !isDeadFrom([...body.slice(tail.valueAt + 1), ...after], 0, tail.value)) return null;
  const el = parseElementBlock(rest, label, rIter0, rNextFn, tail.doneSet, "");
  if (el === null) {
    // destr2-1130: `[, , c]` at v98/v99 — the second leading hole's whole
    // hole-block body fuses into the prologue too.
    const hole = parseHoleBlock(rest, label, rIter0, rNextFn, tail.doneSet, after);
    if (hole === null) return null;
    return { source: begin.args[0]!, rIter: rIter0, rNextFn, rawTarget: "", doneSet: hole.doneSet, rIterNew: rIter0, u: hole.u, u0: tail.u, secondHole: true };
  }
  if (el.rIterNew !== rIter0) return null;
  return { source: begin.args[0]!, rIter: rIter0, rNextFn, rawTarget: el.rawTarget, doneSet: el.doneSet, rIterNew: el.rIterNew, u: el.u, u0: tail.u };
}

/** destr-1130: the threading registers may only be written where the
 *  grammar says — `rIter` only by an `__hbc_iterBegin`/`__hbc_iterNext`
 *  tuple read, `rNextFn` only by the prologue's tuple read or after the
 *  run's last `__hbc_iterNext` (v98/v99 recycle it as scratch once no
 *  further step can read it). */
function threadingIntact(run: readonly Stmt[], rIter: string, rNextFn: string): boolean {
  const leaves: Stmt[] = [];
  const flat = (xs: readonly Stmt[]): void => {
    for (const x of xs) {
      if (x.k === "labeled") flat(x.body);
      else if (x.k === "if") {
        flat(x.then);
        flat(x.else);
      } else leaves.push(x);
    }
  };
  flat(run);
  let lastStep = -1;
  leaves.forEach((x, k) => {
    const c = asCallAssign(x);
    if (c !== null && c.callee === "__hbc_iterNext") lastStep = k;
  });
  let nextFnSeen = false;
  for (const [k, x] of leaves.entries()) {
    const a = asIdentAssign(x);
    if (a === null) continue;
    const isTupleRead = a.value.k === "member" && a.value.computed && a.value.obj.k === "ident" && a.value.obj.name === "__t";
    if (a.name === rIter && !isTupleRead) return false;
    if (a.name === rNextFn) {
      if (!nextFnSeen && isTupleRead) {
        nextFnSeen = true;
        continue;
      }
      if (k < lastStep) return false;
    }
  }
  return true;
}

function parseCloseBlock(body: readonly Stmt[], label: string, doneFinal: ReadonlySet<string>, prevStage: string, rIter: string): { readonly resolvedPrevTarget: string | null } | null {
  let i = 0;
  let resolvedPrevTarget: string | null = null;
  const head = asIdentAssign(body[0] ?? { k: "comment", text: "" });
  if (head !== null && isIdent(head.value) && head.value.name === prevStage) {
    resolvedPrevTarget = head.name;
    i = 1;
  }
  i = skipResets(body, i);
  const doneLocal = new Set(doneFinal);
  i = growEquivSet(body, i, doneLocal);
  const guard = asTailBreakGuard(body[i] ?? { k: "comment", text: "" }, label);
  if (guard === null || !isIdent(guard) || !doneLocal.has(guard.name)) return null;
  i++;
  // v98/v99 copy the iterator before closing it (`r0 = r1;
  // __hbc_iterClose(r0, false)`); the closed value must be the threaded
  // iterator itself (destr-1130: previously the argument went unchecked).
  const iterEquiv = new Set<string>([rIter]);
  i = growEquivSet(body, i, iterEquiv);
  const st = body[i];
  if (st === undefined) return null;
  const close = asCallAssign(st /* also matches a bare `expr` call stmt below */);
  // `__hbc_iterClose` is called for effect only; it may be a bare call
  // statement, not an assignment — handle both.
  const closeArgs = close !== null && close.callee === "__hbc_iterClose" ? close.args : st.k === "expr" && st.expr.k === "call" && st.expr.callee.k === "ident" && st.expr.callee.name === "__hbc_iterClose" ? st.expr.args : null;
  if (closeArgs === null || closeArgs.length !== 2) return null;
  const a0 = closeArgs[0]!;
  const a1 = closeArgs[1]!;
  if (!isIdent(a0) || !iterEquiv.has(a0.name) || a1.k !== "lit" || a1.text !== "false") return null;
  i++;
  const brk = body[i];
  if (brk === undefined || brk.k !== "break" || brk.label !== label) return null;
  if (i + 1 !== body.length) return null;
  return { resolvedPrevTarget };
}

/** True if `reg` is not read anywhere in `list` from index `fromIdx` onward
 *  before it is next redefined (or is never redefined again at all) — i.e.
 *  the value most recently written to `reg` (just before `fromIdx`) is
 *  provably dead. Same defUse-based reasoning as the §4 precondition 7
 *  state-escapes check below, scoped to one register instead of the whole
 *  state-registers set: the load-bearing distinction (BUGS.md 2026-09-02)
 *  between a hole (§2.3, dead) and a direct-commit element whose own raw
 *  register *is* the real, later-read target (`firstTwo`'s `p`/`q`). */
function isDeadFrom(list: readonly Stmt[], fromIdx: number, reg: string): boolean {
  // #37732: only an unconditional redefinition kills (`liveOnEntry`); the
  // first def in pre-order may sit in an `if` arm (a throwing path's scratch
  // reuse) while the normal path still reads the element's register.
  return !liveOnEntry(list.slice(fromIdx)).has(reg);
}

/** Resolves the *previous* iteration's staged raw value (`prevStage`, from
 *  block `k`) now that we know whether the *current* position's own block —
 *  or, once the element scan is over, the close block — committed it via a
 *  leading `real = prevStage;` header (`resolvedHead`, from `parseElementBlock`
 *  / `parseCloseBlock`). Three-way, per BUGS.md 2026-09-02's measurement:
 *  a header match means a real target bound later (staged-commit, §2.1(b));
 *  no header match but `prevStage` is read again before being redefined
 *  means the direct-commit style (§2.1(a)) — the raw register itself *is*
 *  the real target (`firstTwo`'s `p`/`q`); no header match and `prevStage`
 *  is provably dead (`isDeadFrom`) means the position was elided (§2.3, a
 *  hole) — a defaulted element can never be a hole (there is nothing to
 *  default a discarded position to), so that combination is an
 *  unrecognised shape and refuses the whole unit. */
/** Sweep 7 (fixture 630): the stage registers whose value a header copied
 *  into a different target (`_e0_0 = r7`). The pattern binds only the target,
 *  so a read of the stage register after the unit (a hooks deps array
 *  `[r7, r6]`) would see nothing: those registers join state-escapes. */
/** `to = from` (both plain identifiers). */
export function isCopyStmt(s: Stmt | undefined, to: string, from: string): boolean {
  return s !== undefined && s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === to && s.expr.value.k === "ident" && s.expr.value.name === from;
}
export interface StageCopy { readonly reg: string; readonly from: string }
function headStage(stages: StageCopy[], prevStage: string, el: ArrayElement): ArrayElement {
  if (el.hole !== true && el.target !== undefined && el.target !== prevStage) stages.push({ reg: prevStage, from: el.target });
  return el;
}

/** §8.7: how many times each non-register name is bound or written anywhere
 *  in `fnBody`, nested closures included (assignment target, `init`,
 *  destructure pattern binding, and -- conservatively, as if a write --
 *  a nested function's name/parameter or a catch parameter that could
 *  shadow it). `identUses` counts a nested-closure write only as `nested`,
 *  which a read there also bumps, so it cannot prove "written once". One
 *  walk per function body, memoised. */
const slotWritesMemo = new WeakMap<readonly Stmt[], ReadonlyMap<string, number>>();
function slotWrites(fnBody: readonly Stmt[]): ReadonlyMap<string, number> {
  let m = slotWritesMemo.get(fnBody);
  if (m !== undefined) return m;
  const out = new Map<string, number>();
  const bump = (name: string): void => {
    if (!isRegisterName(name)) out.set(name, (out.get(name) ?? 0) + 1);
  };
  const pat = (p: Pattern): void => {
    if (p.k === "pid") bump(p.name);
    else if (p.k === "parr") {
      for (const el of p.elements) if (el.k !== "hole") pat(el.target);
    } else for (const pr of p.props) if (pr.value.k !== "hole") pat(pr.value.target);
  };
  walk(fnBody, {
    expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident") bump(e.target.name);
      else if (e.k === "destructure") pat(e.pattern);
      else if (e.k === "func") for (const q of e.params) bump(q.name);
    },
    stmt: (st) => {
      if (st.k === "init") bump(st.name);
      else if (st.k === "func") {
        bump(st.name);
        for (const q of st.params) bump(q.name);
      } else if (st.k === "try" && st.param !== null) bump(st.param);
    },
  });
  m = out;
  slotWritesMemo.set(fnBody, m);
  return m;
}

/** A stage register that is also some element's own target (hermesc reuses
 *  `a`'s stage as `b`'s direct-commit register) is bound by the pattern. */
function liveStages(stages: readonly StageCopy[], elements: readonly ArrayElement[]): StageCopy[] {
  const bound = new Set(elements.map((e) => e.target));
  return stages.filter((c) => !bound.has(c.reg));
}

/** §8.7: the live stage registers read after the run, as `reg = from`
 *  copies to re-emit after the pattern; null when one is read later but
 *  cannot be restored. A copy is exact only when the slot still holds the
 *  stage value at the run's end: `from` is a name this function declares
 *  (a captured slot of its own environment, so every writer is lexically
 *  inside `fnBody`), written exactly once in the whole function including
 *  nested closures (the header copy -- no iterator callback can change it),
 *  and the run does not write `reg` after that copy. A register live into
 *  an exception handler is refused (the copy runs only on normal exit). */
function stageCopies(stages: readonly StageCopy[], elements: readonly ArrayElement[], run: readonly Stmt[], afterLive: ReadonlySet<string>, fnBody: readonly Stmt[], rawList: readonly Stmt[]): StageCopy[] | null {
  const out: StageCopy[] = [];
  for (const c of liveStages(stages, elements)) {
    if (!afterLive.has(c.reg)) continue;
    if (out.some((o) => o.reg === c.reg)) return null;
    if (isRegisterName(c.from) || !fnBody.some((s) => s.k === "decl" && s.names.includes(c.from))) return null;
    if ((slotWrites(fnBody).get(c.from) ?? 0) !== 1) return null;
    const h = run.findIndex((u) => u.k === "labeled" && isCopyStmt(u.body[0], c.from, c.reg));
    if (h < 0 || (defUse(run.slice(h)).get(c.reg)?.defs.length ?? 0) > 0) return null;
    if (exceptionLiveRegisters(fnBody, rawList).has(c.reg)) return null;
    out.push(c);
  }
  return out;
}

function resolvePending(list: readonly Stmt[], fromIdx: number, prevStage: string, resolvedHead: string | null, prevInit: Expr | undefined): ArrayElement | null {
  if (resolvedHead !== null) return { target: resolvedHead, ...(prevInit !== undefined ? { init: prevInit } : {}) };
  if (isDeadFrom(list, fromIdx, prevStage)) {
    if (prevInit !== undefined) return null; // broken-threading: a defaulted element is never a hole
    return { hole: true };
  }
  return { target: prevStage, ...(prevInit !== undefined ? { init: prevInit } : {}) };
}

function isUndefinedSentinel(u: Expr, fnBody: readonly Stmt[]): boolean {
  if (isUndefLit(u)) return true;
  if (!isIdent(u)) return false;
  return identUses(fnBody, u.name).nested === 0;
}

/** §8.11: a default that reads the undefined sentinel keeps it after the
 *  rewrite, so the writer restores it (`u = undefined` before the pattern).
 *  Sound only when every write of it in the run is `u = undefined`. */
function withUReads(restore: readonly string[], uReads: readonly string[], run: readonly Stmt[]): readonly string[] | null {
  const out = [...restore];
  for (const u of uReads) {
    if (out.includes(u)) continue;
    let undef = 0;
    walk(run, { expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident" && e.target.name === u && isUndefLit(e.value)) undef++;
    } });
    if (undef === 0 || (defUse(run).get(u)?.defs.length ?? 0) !== undef) return null;
    out.push(u);
  }
  return out;
}

/** The sentinel registers the run writes and code outside the run reads
 *  (any read in the function beyond the run's own): deleting the run would
 *  leave those reads on a never-written register. */
function liveSentinels(run: readonly Stmt[], us: readonly Expr[], fnBody: readonly Stmt[]): readonly string[] {
  const out: string[] = [];
  const inRun = defUse(run);
  const all = defUse(fnBody);
  for (const u of us) {
    if (!isIdent(u) || out.includes(u.name)) continue;
    const own = inRun.get(u.name);
    if (own === undefined || own.defs.length === 0) continue;
    if ((all.get(u.name)?.reads.length ?? 0) > own.reads.length) out.push(u.name);
  }
  return out;
}

/** The emitter's pc range guard `if (!(__pc >= lo && __pc <= hi)) { throw p; }`
 *  (re-derived here: a pass imports only the framework). */
function pcGuardRange(s: Stmt | undefined, param: string): { readonly lo: string; readonly hi: string } | null {
  if (s === undefined || s.k !== "if" || s.else.length !== 0) return null;
  if (s.test.k !== "unary" || s.test.op !== "!") return null;
  const inner = s.test.arg;
  if (inner.k !== "logical" || inner.op !== "&&") return null;
  const l = inner.left;
  const r = inner.right;
  if (l.k !== "bin" || l.op !== ">=" || !isIdent(l.left) || l.left.name !== "__pc" || l.right.k !== "lit") return null;
  if (r.k !== "bin" || r.op !== "<=" || !isIdent(r.left) || r.left.name !== "__pc" || r.right.k !== "lit") return null;
  if (s.then.length !== 1 || s.then[0]!.k !== "throw" || !isIdent(s.then[0]!.arg) || s.then[0]!.arg.name !== param) return null;
  return { lo: l.right.text, hi: r.right.text };
}

function asPcStore(s: Stmt | undefined): string | null {
  const a = s === undefined ? null : asIdentAssign(s);
  return a !== null && a.name === "__pc" && a.value.k === "lit" ? a.value.text : null;
}

function isLitText(e: Expr, text: string): boolean {
  return e.k === "lit" && e.text === text;
}

/** Every write of `name` in `stmts` (through labeled/if bodies) is `name = 1`,
 *  and there is at least one. */
function onlyWritesOne(stmts: readonly Stmt[], name: string): boolean {
  let seen = 0;
  let bad = false;
  const walk = (xs: readonly Stmt[]): void => {
    for (const x of xs) {
      if (x.k === "labeled") walk(x.body);
      else if (x.k === "if") {
        walk(x.then);
        walk(x.else);
      } else {
        const a = asIdentAssign(x);
        if (a !== null && a.name === name) {
          if (isLitText(a.value, "1")) seen++;
          else bad = true;
        } else if (identUses([x], name).writes > 0) bad = true;
      }
    }
  };
  walk(stmts);
  return !bad && seen > 0;
}

/** The NewArray lowering: `new Array(0)` before `array-literal` runs, `[]` after. */
function isFreshEmptyArray(e: Expr): boolean {
  if (e.k === "array") return e.elements.length === 0;
  return e.k === "new" && isIdent(e.callee) && e.callee.name === "Array" && e.args.length === 1 && isLitText(e.args[0]!, "0");
}

interface RestResult {
  readonly target: string;
  readonly resolvedPrevTarget: string | null;
  readonly u: Expr;
  /** The loop's scratch registers (index, index copy, value, done flags). */
  readonly scratch: readonly string[];
  /** The step register when it is not written `= 1` inside the rest block
   *  itself (v84/v94 hoist it); the caller proves it from the run. */
  readonly oneOutside: string | null;
}

/** destr2-1130, §8.1: the array rest unit (§2.4) including its pc-tracked
 *  region. `Lr: { [real = prevStage;] arr = []; idx = 0; [one = 1;]
 *  [flag copies] if (done) break Lr; while (true) { <tail>; [idx2 = idx;]
 *  if (done') break Lr; [idx2 = idx;] try { __pc = k; arr[idx2] = v;
 *  __pc = k2; idx = idx2 + one; continue; } catch (e) { if (!(__pc >= k &&
 *  __pc <= k)) throw e; __exc = e; [rX = __exc;] Lc: { [rX = __exc;]
 *  if (done') break Lc; [it copies] __hbc_iterClose(it, true); break Lc; }
 *  throw rX; } } }`. The region guards exactly one statement — the append
 *  onto the fresh array — and its handler is exactly the standard
 *  close-if-not-done-then-rethrow protocol. */
const NO_STORE: Stmt = { k: "comment", text: "" };
function parseRestBlock(body: readonly Stmt[], label: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>, prevStage: string): RestResult | null {
  let i = 0;
  let resolvedPrevTarget: string | null = null;
  const head = asIdentAssign(body[0] ?? { k: "comment", text: "" });
  if (prevStage !== "" && head !== null && isIdent(head.value) && head.value.name === prevStage) {
    resolvedPrevTarget = head.name;
    i = 1;
  }
  let arr: string | null = null;
  let idx: string | null = null;
  let one: string | null = null;
  const doneLocal = new Set(prevDone);
  for (; i < body.length; i++) {
    const a = asIdentAssign(body[i]!);
    if (a === null) break;
    const c = asCopy(body[i]!);
    if (c !== null && doneLocal.has(c.from)) doneLocal.add(c.to); // v96 interleaves the flag copy
    else if (arr === null && isFreshEmptyArray(a.value)) arr = a.name;
    else if (idx === null && isLitText(a.value, "0")) idx = a.name;
    else if (one === null && isLitText(a.value, "1")) one = a.name;
    else if (!isResetStmt(body[i]!)) break;
  }
  if (arr === null || idx === null) return null;
  i = growEquivSet(body, i, doneLocal);
  const g0 = asTailBreakGuard(body[i] ?? { k: "comment", text: "" }, label);
  if (g0 === null || !isIdent(g0) || !doneLocal.has(g0.name)) return null;
  const loop = body[i + 1];
  if (loop === undefined || loop.k !== "while" || loop.label !== null || i + 2 !== body.length) return null;
  if (loop.test !== undefined && !isLitText(loop.test, "true")) return null;
  // The loop body carries pc stores of its own outside the try (§8.1 R1 view).
  const lb = [...stripPcStores(loop.body.slice(0, -1)), ...loop.body.slice(-1)];
  const tail = parseTail(lb, 0, rIter, rNextFn);
  if (tail === null || tail.value === null || tail.rIterNew !== rIter) return null;
  const doneSet = new Set(tail.doneSet);
  let j = tail.next;
  let idx2 = idx;
  const takeIdxCopy = (): void => {
    const c = asCopy(lb[j] ?? { k: "comment", text: "" });
    if (idx2 === idx && c !== null && c.from === idx) {
      idx2 = c.to;
      j++;
    }
  };
  takeIdxCopy();
  const g1 = asTailBreakGuard(lb[j] ?? { k: "comment", text: "" }, label);
  if (g1 === null || !isIdent(g1) || !doneSet.has(g1.name)) return null;
  j++;
  takeIdxCopy();
  const tr = lb[j];
  if (tr === undefined || tr.k !== "try" || tr.param === null || (tr.finalizer !== undefined && tr.finalizer.length > 0)) return null;
  // Try block: exactly the append and the index bump (§8.1 R2). Three
  // layouts, all with the same meaning:
  //  (a) as structured: `try { __pc = k; arr[i'] = v; __pc = k'; i = i' +
  //      one; continue; }` -- the guard (R3) confines the handler to `[k, k]`;
  //  (b) after stage-A `try-tail` (spec 22 section 8): `try { __pc = k;
  //      arr[i'] = v; } catch {..} i = i' + one; continue;` -- the bump's own
  //      pc store sits after the try and was dropped from `lb` by the R1 view;
  //  (c) as (b) once the emitter printed no guard and try-clean deleted every
  //      unobserved store: `try { arr[i'] = v; } catch (e) { __exc = e; ..}`.
  //      The lexical try then guards exactly the append, which is what R3's
  //      `[k, k]` range proves in (a)/(b); a store-less try must have no guard.
  let b: readonly Stmt[];
  if (j + 1 === lb.length) {
    b = tr.block;
    if (b.length !== 5 || asPcStore(b[0]) === null || asPcStore(b[2]) === null) return null;
  } else {
    if (j + 3 !== lb.length) return null;
    const tb = tr.block;
    if (tb.length === 2 && asPcStore(tb[0]) !== null) b = [tb[0]!, tb[1]!, tb[0]!, lb[j + 1]!, lb[j + 2]!];
    else if (tb.length === 1 && !hasPcStore(tr.handler)) b = [NO_STORE, tb[0]!, NO_STORE, lb[j + 1]!, lb[j + 2]!];
    else return null;
  }
  const k = asPcStore(b[0]); // null only in layout (c)
  const st = b[1]!;
  if (st.k !== "expr" || st.expr.k !== "assign") return null;
  const tgt = st.expr.target;
  if (tgt.k !== "member" || !tgt.computed || !isIdent(tgt.obj) || tgt.obj.name !== arr || !isIdent(tgt.prop) || tgt.prop.name !== idx2) return null;
  if (!isIdent(st.expr.value) || st.expr.value.name !== tail.value) return null;
  const bump = asIdentAssign(b[3]!);
  if (bump === null || bump.name !== idx || bump.value.k !== "bin" || bump.value.op !== "+" || !isIdent(bump.value.left) || bump.value.left.name !== idx2) return null;
  const step = bump.value.right;
  let oneOutside: string | null = null;
  if (isIdent(step)) {
    if (step.name !== one) oneOutside = step.name;
  } else if (!isLitText(step, "1")) return null;
  const cont = b[4]!;
  if (cont.k !== "continue" || cont.label !== null) return null;
  // Handler: guard on exactly [k, k], `__exc = e`, close-if-not-done, rethrow.
  const h0 = stripPcStores(tr.handler);
  let h: readonly Stmt[];
  if (k !== null) {
    const range = pcGuardRange(h0[0], tr.param);
    if (range === null || range.lo !== k || range.hi !== k) return null;
    h = h0;
  } else {
    if (pcGuardRange(h0[0], tr.param) !== null) return null; // a guard with no entry store of its own
    h = [{ k: "comment", text: "" }, ...h0];
  }
  const exc = asIdentAssign(h[1] ?? { k: "comment", text: "" });
  if (exc === null || exc.name !== "__exc" || !isIdent(exc.value) || exc.value.name !== tr.param) return null;
  let hi = 2;
  let rX: string | null = null;
  const asExcRead = (s: Stmt | undefined): string | null => {
    const a = s === undefined ? null : asIdentAssign(s);
    return a !== null && isRegisterName(a.name) && isIdent(a.value) && a.value.name === "__exc" ? a.name : null;
  };
  const pre = asExcRead(h[hi]);
  if (pre !== null) {
    rX = pre;
    hi++;
  }
  const fc = rX !== null ? flagCopy(h[hi], rX, doneSet) : null;
  if (fc !== null) hi++;
  const lc = h[hi];
  if (lc === undefined || lc.k !== "labeled" || hi + 2 !== h.length) return null;
  const cb = lc.body;
  let ci = 0;
  if (rX === null) {
    rX = asExcRead(cb[0]);
    if (rX === null) return null;
    ci = 1;
  }
  const g2 = asTailBreakGuard(cb[ci] ?? { k: "comment", text: "" }, lc.label);
  if (g2 === null || !isIdent(g2) || (fc !== null ? g2.name !== fc : !doneSet.has(g2.name))) return null;
  ci++;
  const iterEquiv = new Set<string>([rIter]);
  ci = growEquivSet(cb, ci, iterEquiv);
  const cl = cb[ci];
  if (cl === undefined || cl.k !== "expr" || cl.expr.k !== "call" || !isIdent(cl.expr.callee) || cl.expr.callee.name !== "__hbc_iterClose") return null;
  const ca = cl.expr.args;
  if (ca.length !== 2 || !isIdent(ca[0]!) || !iterEquiv.has(ca[0]!.name) || !isLitText(ca[1]!, "true")) return null;
  const cbk = cb[ci + 1];
  if (cbk === undefined || cbk.k !== "break" || cbk.label !== lc.label || ci + 2 !== cb.length) return null;
  const th = h[hi + 1]!;
  if (th.k !== "throw" || !isIdent(th.arg) || th.arg.name !== rX) return null;
  // Distinct roles: the rest array is never a loop scratch or threading register.
  // The in-block step register (`one = 1`) is deleted with the run too:
  // hermesc may reuse it later as a constant `1` (Sweep 7 #37633, fixture
  // 631: the start index of a later `[x, ...t]` spread).
  const scratch = [idx, idx2, tail.value, ...doneSet, ...(one !== null ? [one] : [])];
  for (const r of [arr, idx, idx2, tail.value, ...(one !== null ? [one] : []), ...(oneOutside !== null ? [oneOutside] : [])]) {
    if (!isRegisterName(r) || r === rIter || r === rNextFn) return null;
  }
  if ([idx, idx2, tail.value, one, oneOutside].includes(arr)) return null;
  return { target: arr, resolvedPrevTarget, u: tail.u, scratch, oneOutside };
}

/** §8.1 R1: `__pc = n` stores are the emitter's exception-table cursor; a
 *  store only matters to a handler that reads `__pc` before the next store.
 *  Dropping the run's stores is sound iff the run is not nested inside any
 *  try (block or handler) and every try in the function opens with its own
 *  entry store (so no handler can observe a value written by the run). */
function pcStoresInert(list: readonly Stmt[], startIndex: number, fnBody: readonly Stmt[]): boolean {
  const anchor = list[startIndex];
  let ok = true;
  const contains = (xs: readonly Stmt[]): boolean => {
    for (const x of xs) {
      if (x === anchor) return true;
      for (const key of ["then", "else", "body", "block", "handler", "finalizer"] as const) {
        const v = (x as unknown as Record<string, unknown>)[key];
        if (Array.isArray(v) && contains(v as readonly Stmt[])) return true;
      }
      if (x.k === "switch") for (const c of x.cases) if (contains(c.body)) return true;
    }
    return false;
  };
  const walk = (xs: readonly Stmt[]): void => {
    for (const x of xs) {
      if (x.k === "try") {
        if (asPcStore(x.block[0]) === null) ok = false;
        if (contains(x.block) || contains(x.handler) || contains(x.finalizer ?? [])) ok = false;
      }
      for (const key of ["then", "else", "body", "block", "handler", "finalizer"] as const) {
        const v = (x as unknown as Record<string, unknown>)[key];
        if (Array.isArray(v)) walk(v as readonly Stmt[]);
      }
      if (x.k === "switch") for (const c of x.cases) walk(c.body);
    }
  };
  walk(fnBody);
  return ok;
}

/** Removes `__pc = n` stores from a block body (through labeled/if only). */
function stripPcStores(body: readonly Stmt[]): readonly Stmt[] {
  const out: Stmt[] = [];
  for (const s of body) {
    if (asPcStore(s) !== null) continue;
    if (s.k === "labeled") out.push({ ...s, body: stripPcStores(s.body) });
    else if (s.k === "if") out.push({ ...s, then: stripPcStores(s.then), else: stripPcStores(s.else) });
    else out.push(s);
  }
  return out;
}

function hasPcStore(body: readonly Stmt[]): boolean {
  return body.some((s) => asPcStore(s) !== null || (s.k === "labeled" && hasPcStore(s.body)) || (s.k === "if" && (hasPcStore(s.then) || hasPcStore(s.else))));
}

function noPcOrTry(body: readonly Stmt[]): boolean {
  for (const s of body) {
    if (s.k === "try") return false;
    if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && (s.expr.target.name === "__pc" || s.expr.target.name === "__exc")) return false;
    if (s.k === "labeled" && !noPcOrTry(s.body)) return false;
    if (s.k === "if" && (!noPcOrTry(s.then) || !noPcOrTry(s.else))) return false;
  }
  return true;
}

/** §8.2: the scratch registers a run copies its next-method register into
 *  (`rX = rNext`, at most one step each); written by the run, so a stale
 *  read after it is a state escape like any other internal register. */
/** §8.2: an element target is a register or a plain named binding the
 *  emitter declared (a closure-captured `_eN_k`, a named local) — never an
 *  emitter-internal `__` name. A named binding's commit is a visible store,
 *  so `check`'s expansion emits it at its position in the protocol. */
function isBindingTarget(name: string): boolean {
  return isRegisterName(name) || (/^[A-Za-z_$][\w$]*$/.test(name) && !name.startsWith("__") && name !== "undefined" && name !== "arguments" && name !== "eval");
}

function nextFnAliases(run: readonly Stmt[], rNextFn: string): readonly string[] {
  const out = new Set<string>();
  const walk = (xs: readonly Stmt[]): void => {
    for (const [k, x] of xs.entries()) {
      if (x.k === "labeled") walk(x.body);
      else if (x.k === "if") {
        walk(x.then);
        walk(x.else);
      } else {
        const c = asCopy(x);
        const next = xs[k + 1];
        const step = next === undefined ? null : asCallAssign(next);
        if (c !== null && c.from === rNextFn && step !== null && step.callee === "__hbc_iterNext" && step.args.length === 2 && isIdent(step.args[1]!) && step.args[1].name === c.to) out.add(c.to);
      }
    }
  };
  walk(run);
  return [...out];
}

const isBeginStmt = (s: Stmt): boolean => {
  const c = asCallAssign(s);
  return c !== null && c.callee === "__hbc_iterBegin";
};

/** §8.3: the statements of a labeled anchor before its top-level
 *  `__hbc_iterBegin`, when they can leave the label unchanged: none names
 *  the label in a `break`/`continue` (a labeled block only intercepts its
 *  own label's break) and none is a declaration (the block scopes them). */
export function peelableLead(anchor: Stmt): readonly Stmt[] | null {
  if (anchor.k !== "labeled") return null;
  const b = anchor.body.findIndex(isBeginStmt);
  if (b <= 0) return null;
  const lead = anchor.body.slice(0, b);
  let ok = true;
  walk(lead, { stmt: (s) => {
    if ((s.k === "break" || s.k === "continue") && s.label === anchor.label) ok = false;
  } });
  for (const s of lead) if (s.k === "decl" || s.k === "init" || s.k === "func" || s.k === "classdecl" || s.k === "raw" || s.k === "labeled" && s.label === anchor.label) ok = false;
  return ok ? lead : null;
}

/** §8.5: the next-method name a fused first step is viewed under. Not a
 *  register and never emitted, so no later step can thread it: a fused site
 *  is necessarily a single-element pattern. */
export const FUSED_NEXT = "__hbc_fusedNext";

/** §8.5: a single-element pattern's first step reads the begin tuple
 *  directly, `__t = begin(x); __t = __hbc_iterNext(__t[0], __t[1]); v =
 *  __t[0]; rI = __t[1]`. Views it as the threaded form `rI = __t[0];
 *  FUSED_NEXT = __t[1]; __t = __hbc_iterNext(rI, FUSED_NEXT)`: same calls
 *  and tuple reads in the same order, and the extra early write of `rI` is
 *  read only by the step (the next write of `rI` is the step's own tuple
 *  read). Returns null when the body has no fused first step. */
function unfusedFirstStep(body: readonly Stmt[]): readonly Stmt[] | null {
  const b = body.findIndex(isBeginStmt);
  if (b < 0) return null;
  const begin = asCallAssign(body[b]!)!;
  const step = body[b + 1] === undefined ? null : asCallAssign(body[b + 1]!);
  if (step === null || step.callee !== "__hbc_iterNext" || step.to !== begin.to || step.args.length !== 2) return null;
  const tupleArg = (e: Expr, i: number): boolean => e.k === "member" && e.computed && isIdent(e.obj) && e.obj.name === begin.to && e.prop.k === "lit" && e.prop.text === String(i);
  if (!tupleArg(step.args[0]!, 0) || !tupleArg(step.args[1]!, 1)) return null;
  if (body[b + 2] === undefined || asTupleRead(body[b + 2]!, begin.to, 0) === null) return null;
  const rI = body[b + 3] === undefined ? null : asTupleRead(body[b + 3]!, begin.to, 1);
  if (rI === null || !isRegisterName(rI)) return null;
  const tmp: Expr = { k: "ident", name: begin.to };
  const read = (to: string, i: number): Stmt => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name: to }, value: { k: "member", obj: tmp, prop: { k: "lit", text: String(i) }, computed: true } } });
  const call: Stmt = { k: "expr", expr: { k: "assign", target: tmp, value: { k: "call", callee: { k: "ident", name: "__hbc_iterNext" }, args: [{ k: "ident", name: rI }, { k: "ident", name: FUSED_NEXT }] } } };
  return [...body.slice(0, b + 1), read(rI, 0), read(FUSED_NEXT, 1), call, ...body.slice(b + 2)];
}

/** §8.9 (destr-1213): register facts along the paths of one defaulted unit.
 *  `done` = holds the iterator's done flag *for this element*; `val` = holds
 *  this element's value (`undefined` when the iterator was already done). */
type Tag = "done" | "val";
type Flow = Map<string, Tag>;
const joinFlows = (fs: readonly Flow[]): Flow | null => {
  if (fs.length === 0) return null;
  const out = new Map(fs[0]!);
  for (const f of fs.slice(1)) for (const [r, t] of out) if (f.get(r) !== t) out.delete(r);
  return out;
};
/** Walks `body` from `state`, recording the state at every `break L` (and
 *  `if (x) break L`) into `exits`. `special` overrides a statement's effect
 *  on the facts. Returns the fall-through state, `null` when every path left,
 *  or `"bad"` for a statement outside the unit's small grammar. */
function walkFlow(body: readonly Stmt[], state0: Flow, exits: Map<string, Flow[]>, special: ReadonlyMap<Stmt, (f: Flow) => void>): Flow | null | "bad" {
  let state = new Map(state0);
  const exit = (l: string, f: Flow): void => {
    exits.set(l, [...(exits.get(l) ?? []), new Map(f)]);
  };
  for (const s of body) {
    const sp = special.get(s);
    if (sp !== undefined) {
      sp(state);
      continue;
    }
    if (s.k === "break" && s.label !== null) {
      exit(s.label, state);
      return null;
    }
    if (s.k === "if" && s.else.length === 0 && s.then.length === 1 && s.then[0]!.k === "break" && s.then[0]!.label !== null) {
      exit(s.then[0]!.label, state);
      continue;
    }
    if (s.k === "labeled") {
      const inner = walkFlow(s.body, state, exits, special);
      if (inner === "bad") return "bad";
      const fs = [...(exits.get(s.label) ?? []), ...(inner !== null ? [inner] : [])];
      exits.delete(s.label);
      const j = joinFlows(fs);
      if (j === null) return null;
      state = j;
      continue;
    }
    if (s.k !== "expr") return "bad";
    const c = asCopy(s);
    for (const [name, du] of defUse([s])) if (du.defs.length > 0) state.delete(name);
    if (c !== null && state0 !== undefined) {
      const t = state.get(c.from);
      if (t !== undefined) state.set(c.to, t);
    }
  }
  return state;
}
const tagsOf = (f: Flow | null, t: Tag): Set<string> => new Set([...(f ?? new Map<string, Tag>())].filter(([, x]) => x === t).map(([r]) => r));

/** §8.11: the one register copy a shared-close handler may make before the
 *  close test (`rF = rDk`): a done flag of this element into a fresh
 *  register that is not the exception register. Returns `rF`. */
function flagCopy(s: Stmt | undefined, rX: string, doneOk: ReadonlySet<string>): string | null {
  const c = s === undefined ? null : asCopy(s);
  if (c === null || !isRegisterName(c.to) || c.to === rX || c.from === rX || !doneOk.has(c.from)) return null;
  return c.to;
}

/** §8.11 (destrmerge-1213): HBC 98+ share ONE abrupt-close block between
 *  the tries of a pattern. `L0: { ...run...; continuation }` is followed by
 *  the tail `Lc: { if (rF) break Lc; [rI = it;] __hbc_iterClose(rI, true);
 *  break Lc; } throw rE;`, and every handler ends `break L0`. When `L0`'s
 *  body never completes normally and every reference to `L0` is the last
 *  statement of a catch, the tail runs only after those breaks, so
 *  inlining it at each of them, unwrapping `L0` and dropping the tail is
 *  an exact rewrite: each handler becomes the §8.9 one (plus the flag
 *  copy). Returns the inlined list and the indices (into it) of the
 *  top-level statements holding an inlined handler, or `null`. */
export function inlineSharedTail(list: readonly Stmt[], p: number): { readonly list: readonly Stmt[]; readonly hits: readonly number[] } | null {
  const l0 = list[p];
  const lc = list[p + 1];
  const th = list[p + 2];
  if (l0 === undefined || l0.k !== "labeled" || lc === undefined || lc.k !== "labeled" || th === undefined || th.k !== "throw" || !isIdent(th.arg) || !isRegisterName(th.arg.name)) return null;
  // The tail: close-if-not-done, then rethrow; nothing else.
  const g = asTailBreakGuard(lc.body[0] ?? NO_STORE, lc.label);
  if (g === null || !isIdent(g) || !isRegisterName(g.name)) return null;
  const equiv = new Set<string>();
  let ci = 1;
  for (; ci < lc.body.length - 2; ci++) {
    const c = asCopy(lc.body[ci]!);
    if (c === null || !isRegisterName(c.to) || !isRegisterName(c.from)) return null;
    equiv.add(c.to);
  }
  const cl = lc.body[ci];
  const bk = lc.body[ci + 1];
  if (cl === undefined || cl.k !== "expr" || cl.expr.k !== "call" || !isIdent(cl.expr.callee) || cl.expr.callee.name !== "__hbc_iterClose" || cl.expr.args.length !== 2 || !isLitText(cl.expr.args[1]!, "true")) return null;
  if (bk === undefined || bk.k !== "break" || bk.label !== lc.label || ci + 2 !== lc.body.length) return null;
  // L0's body never completes normally.
  const last = l0.body[l0.body.length - 1];
  if (last === undefined || !(last.k === "return" || last.k === "throw" || (last.k === "break" && last.label !== null && last.label !== l0.label))) return null;
  let seen = 0;
  let inlined = 0;
  const hitTops = new Set<number>();
  let top = -1;
  const fs = (s: Stmt): Stmt => {
    if ((s.k === "break" || s.k === "continue") && s.label === l0.label) seen++;
    if (s.k === "func" || s.k === "classdecl") return s;
    if (s.k === "try" && s.param !== null) {
      const hl = s.handler[s.handler.length - 1];
      if (hl !== undefined && hl.k === "break" && hl.label === l0.label) {
        inlined++;
        hitTops.add(top);
        return { ...s, handler: [...s.handler.slice(0, -1), lc, th] };
      }
    }
    return s;
  };
  const body: Stmt[] = [];
  for (const [i, s] of l0.body.entries()) {
    top = i;
    body.push(mapStmts([s], fs)[0]!);
  }
  if (inlined === 0 || seen !== inlined) return null;
  return { list: [...list.slice(0, p), ...body, ...list.slice(p + 3)], hits: [...hitTops].map((i) => p + i) };
}

/** The abrupt-close handler hermesc puts around a default (§8.9) and around
 *  the rest append (§8.1): `[guard;] __exc = e; [rX = __exc;] Lc: { [rX =
 *  __exc;] if (done) break Lc; [it copies] __hbc_iterClose(it, true); break
 *  Lc; } throw rX;`. With an entry store `k`, the guard must be exactly
 *  `[k, k]`; without one there must be no guard. */
function closeHandlerOk(tr: Extract<Stmt, { k: "try" }>, k: string | null, doneOk: ReadonlySet<string>, rIter: string): boolean {
  if (tr.param === null || (tr.finalizer !== undefined && tr.finalizer.length > 0)) return false;
  const h0 = stripPcStores(tr.handler);
  let h: readonly Stmt[];
  if (k !== null) {
    const range = pcGuardRange(h0[0], tr.param);
    if (range === null || range.lo !== k || range.hi !== k) return false;
    h = h0;
  } else {
    if (pcGuardRange(h0[0], tr.param) !== null) return false;
    h = [NO_STORE, ...h0];
  }
  const exc = asIdentAssign(h[1] ?? NO_STORE);
  if (exc === null || exc.name !== "__exc" || !isIdent(exc.value) || exc.value.name !== tr.param) return false;
  const asExcRead = (s: Stmt | undefined): string | null => {
    const a = s === undefined ? null : asIdentAssign(s);
    return a !== null && isRegisterName(a.name) && isIdent(a.value) && a.value.name === "__exc" ? a.name : null;
  };
  let hi = 2;
  let rX = asExcRead(h[hi]);
  if (rX !== null) hi++;
  const fc = rX !== null ? flagCopy(h[hi], rX, doneOk) : null;
  if (fc !== null) hi++;
  const lc = h[hi];
  if (lc === undefined || lc.k !== "labeled" || hi + 2 !== h.length) return false;
  const cb = lc.body;
  let ci = 0;
  if (rX === null) {
    rX = asExcRead(cb[0]);
    if (rX === null) return false;
    ci = 1;
  }
  const g = asTailBreakGuard(cb[ci] ?? NO_STORE, lc.label);
  if (g === null || !isIdent(g) || (fc !== null ? g.name !== fc : !doneOk.has(g.name))) return false;
  ci++;
  const iterEquiv = new Set<string>([rIter]);
  ci = growEquivSet(cb, ci, iterEquiv);
  const cl = cb[ci];
  if (cl === undefined || cl.k !== "expr" || cl.expr.k !== "call" || !isIdent(cl.expr.callee) || cl.expr.callee.name !== "__hbc_iterClose") return false;
  const ca = cl.expr.args;
  if (ca.length !== 2 || !isIdent(ca[0]!) || !iterEquiv.has(ca[0]!.name) || !isLitText(ca[1]!, "true")) return false;
  const cbk = cb[ci + 1];
  if (cbk === undefined || cbk.k !== "break" || cbk.label !== lc.label || ci + 2 !== cb.length) return false;
  const th = h[hi + 1]!;
  return th.k === "throw" && isIdent(th.arg) && th.arg.name === rX;
}

interface TriedResult {
  readonly resolvedPrevTarget: string | null;
  readonly rawTarget: string;
  readonly doneSet: ReadonlySet<string>;
  readonly rIterNew: string;
  readonly u: Expr;
  readonly init: Expr;
  /** The default's statements write the next-method register: no later
   *  element or rest step may follow. */
  readonly writesNextFn: boolean;
  /** The default reads the undefined-sentinel register `u` (§8.11). */
  readonly readsU?: string;
  readonly source?: Expr;
  readonly rIter?: string;
  readonly rNextFn?: string;
}

/** §8.9: a per-element default whose evaluation hermesc (HBC 98+) wraps in
 *  an abrupt-close try. `Lo: { Ld: { <step unit> } try { <default>; rS =
 *  init; [flag copies] break Lo; } catch (e) { <close protocol> } }`, the
 *  step unit being either the prologue (`prev === null`: begin, tuple reads,
 *  step, `if (done) break Ld; rS = v; if (v !== u) break Lo; break Ld;`) or
 *  a later element (`Ls: { [real = prevStage; prevStage = undefined;] [rS =
 *  undefined;] if (prevDone) break Ls; step; if (done) break Ld; rS = v;
 *  break Ls; } [copies] if (x !== u) break Lo; break Ld;`). Every flag and
 *  value test is proved by `walkFlow` on every path, not by register names. */
function parseTriedUnit(lo: Extract<Stmt, { k: "labeled" }>, prev: { readonly rIter: string; readonly rNextFn: string; readonly prevDone: ReadonlySet<string>; readonly prevStage: string } | null, priorWrites: ReadonlySet<string>): TriedResult | null {
  if (lo.body.length !== 2) return null;
  const ld = lo.body[0]!;
  const tr = lo.body[1]!;
  if (ld.k !== "labeled" || tr.k !== "try") return null;
  const special = new Map<Stmt, (f: Flow) => void>();
  const entry: Flow = new Map();
  let sb: readonly Stmt[]; // the body holding the step
  let i0: number;
  let rIter: string;
  let rNextFn: string;
  let source: Expr | undefined;
  let resolvedPrevTarget: string | null = null;
  let headWrites: string[] = [];
  if (prev === null) {
    sb = ld.body;
    const begin = asCallAssign(sb[0] ?? NO_STORE);
    if (begin === null || begin.callee !== "__hbc_iterBegin" || begin.args.length !== 1) return null;
    source = begin.args[0]!;
    const ri = asTupleRead(sb[1] ?? NO_STORE, begin.to, 0);
    const rn = asTupleRead(sb[2] ?? NO_STORE, begin.to, 1);
    if (ri === null || rn === null) return null;
    rIter = ri;
    rNextFn = rn;
    i0 = 3;
  } else {
    ({ rIter, rNextFn } = prev);
    const ls = ld.body[0];
    if (ls === undefined || ls.k !== "labeled") return null;
    sb = ls.body;
    for (const r of prev.prevDone) entry.set(r, "done");
    const head = asIdentAssign(sb[0] ?? NO_STORE);
    i0 = 0;
    if (head !== null && isIdent(head.value) && head.value.name === prev.prevStage && isRegisterName(prev.prevStage) && isResetStmt(sb[1] ?? NO_STORE) && asIdentAssign(sb[1]!)!.name === prev.prevStage) {
      resolvedPrevTarget = head.name;
      headWrites = [head.name];
      i0 = 2;
    }
    // Before the step every path that skips it has a done iterator, so a
    // reset register holds this element's value (`undefined`).
    for (let k = resolvedPrevTarget !== null ? 1 : 0; k < sb.length && asCallAssign(sb[k]!)?.callee !== "__hbc_iterNext"; k++) {
      const s = sb[k]!;
      if (isResetStmt(s)) special.set(s, (f) => f.set(asIdentAssign(s)!.name, "val"));
    }
  }
  // The step: find it, parse the shared tail from the earliest start that fits.
  const stepAt = sb.findIndex((s) => asCallAssign(s)?.callee === "__hbc_iterNext");
  if (stepAt < 0 || sb.slice(stepAt + 1).some((s) => asCallAssign(s)?.callee === "__hbc_iterNext")) return null;
  let tail: TailResult | null = null;
  for (let k = Math.min(stepAt, Math.max(i0, stepAt - 1)); k <= stepAt && tail === null; k++) {
    if (k < i0) continue;
    if (sb.slice(i0, k).some((s) => s.k !== "expr" && s.k !== "if")) return null;
    tail = parseTail(sb, k, rIter, rNextFn);
  }
  if (prev === null && tail === null) tail = parseTail(sb, i0, rIter, rNextFn);
  if (tail === null || tail.value === null) return null;
  const valueAt = tail.valueAt;
  special.set(sb[valueAt - 1]!, (f) => {
    for (const [r, t] of [...f]) if (t === "done" || t === "val") f.delete(r);
    f.delete(asCallAssign(sb[valueAt - 1]!)!.to);
  });
  special.set(sb[valueAt]!, (f) => f.set(tail!.value!, "val"));
  const cmpAt = sb.findIndex((s, k) => k > valueAt && k < tail!.next && tail!.doneSet.has(asIdentAssign(s)?.name ?? "") && asIdentAssign(s)!.value.k === "bin");
  if (cmpAt < 0) return null;
  special.set(sb[cmpAt]!, (f) => {
    for (const [r, t] of [...f]) if (t === "done") f.delete(r);
    f.set(asIdentAssign(sb[cmpAt]!)!.name, "done");
  });
  // Statements outside the tail: only copies, resets, guards, the stage write, breaks.
  const plain = (xs: readonly Stmt[]): boolean => xs.every((s) => s.k === "break" || (s.k === "if" && asTailBreakGuard(s, (s.then[0] as { label?: string } | undefined)?.label ?? "") !== null) || (asIdentAssign(s) !== null && isRegisterName(asIdentAssign(s)!.name) && (isIdent(asIdentAssign(s)!.value) || isUndefLit(asIdentAssign(s)!.value))));
  const ldRest = prev === null ? [] : ld.body.slice(1);
  if (!plain(sb.slice(i0, stepAt)) || !plain(sb.slice(tail.next)) || !plain(ldRest)) return null;
  // Every guard must test a fact: `break Ld`/`break Ls` only on done, `break
  // Lo` only on `val !== u`.
  const guardsOk = (xs: readonly Stmt[]): boolean => {
    for (const s of xs) if (s.k === "if") {
      const l = (s.then[0] as { label: string }).label;
      special.set(s, (f) => {
        const t = s.test;
        if (l === lo.label) {
          if (!(t.k === "bin" && t.op === "!==" && isIdent(t.left) && f.get(t.left.name) === "val" && exprEq(t.right, tail!.u))) bad = true;
        } else if (!(isIdent(t) && f.get(t.name) === "done")) bad = true;
        exits.set(l, [...(exits.get(l) ?? []), new Map(f)]);
      });
    }
    return true;
  };
  let bad = false;
  const exits = new Map<string, Flow[]>();
  guardsOk(sb);
  guardsOk(ldRest);
  if (prev !== null && tail.rIterNew !== rIter) return null; // broken-threading
  const tryEntry = walkFlow([ld], entry, exits, special);
  if (bad || tryEntry === "bad" || tryEntry === null) return null;
  const valExits = exits.get(lo.label) ?? [];
  if (valExits.length === 0 || [...exits.keys()].some((l) => l !== lo.label)) return null;
  // The try block: an optional entry store `k` (every store in it is `k`),
  // the default's statements ending in `rS = init`, flag copies, `break Lo`.
  let blk = tr.block;
  const k = asPcStore(blk[0]);
  if (k !== null) {
    if (blk.some((s) => asPcStore(s) !== null && asPcStore(s) !== k)) return null;
    blk = blk.filter((s) => asPcStore(s) === null);
  } else if (hasPcStore(blk)) return null;
  const last = blk[blk.length - 1];
  if (last === undefined || last.k !== "break" || last.label !== lo.label) return null;
  const body = blk.slice(0, -1);
  if (!body.every((s) => s.k === "expr")) return null;
  let st: Flow = new Map(tryEntry);
  const before: Flow[] = [];
  let doneAlways = tagsOf(st, "done");
  for (const s of body) {
    before.push(new Map(st));
    const r = walkFlow([s], st, new Map(), new Map());
    if (r === "bad" || r === null) return null;
    st = r;
    const d = tagsOf(st, "done");
    doneAlways = new Set([...doneAlways].filter((x) => d.has(x)));
  }
  let j = body.length - 1;
  while (j >= 0) {
    const c = asCopy(body[j]!);
    if (c === null || before[j]!.get(c.from) !== "done") break;
    j--;
  }
  if (j < 0) return null;
  const defStmts = body.slice(0, j + 1);
  const fin = asIdentAssign(defStmts[defStmts.length - 1]!);
  if (fin === null || !isRegisterName(fin.name)) return null;
  const rS = fin.name;
  if (!valExits.every((f) => f.get(rS) === "val")) return null; // not-undefined-guard
  const init = collapseDefault(defStmts, rS);
  if (init === null) return null;
  // default-reads-body-state: the default reads only its own temporaries,
  // registers the run never wrote, and targets already committed.
  const defWrites = new Set<string>();
  for (const [r, du] of defUse(defStmts)) if (du.defs.length > 0) defWrites.add(r);
  if (defWrites.has(rIter)) return null; // broken-threading
  // §8.11: hermesc reuses the next-method register as a scratch once no
  // step is left (`twoDefaults`' last default); the caller refuses a later step.
  const unitOther = new Set<string>(priorWrites);
  for (const [r, du] of defUse([ld])) if (du.defs.length > 0) unitOther.add(r);
  for (const r of headWrites) unitOther.delete(r);
  const seen = new Set<string>();
  // §8.11: the undefined sentinel may be the call's `this` (`Reflect.apply(f,
  // u, ..)`); the caller proves it holds `undefined` and restores it.
  const uName = isIdent(tail.u) ? tail.u.name : null;
  let readsU = false;
  for (const s of defStmts) {
    for (const [r, du] of defUse([s])) {
      if (du.reads.length > 0 && !seen.has(r) && r === uName) readsU = true;
      else if (du.reads.length > 0 && !seen.has(r) && unitOther.has(r)) return null; // default-reads-body-state
    }
    for (const [r, du] of defUse([s])) if (du.defs.length > 0) seen.add(r);
  }
  if (!closeHandlerOk(tr, k, doneAlways, rIter)) return null; // pc-tracked-region
  const loExit = joinFlows([...valExits, st]);
  const doneSet = tagsOf(loExit, "done");
  if (doneSet.size === 0) return null; // broken-threading
  return { resolvedPrevTarget, rawTarget: rS, doneSet, rIterNew: tail.rIterNew, u: tail.u, init, writesNextFn: defWrites.has(rNextFn), ...(readsU ? { readsU: uName! } : {}), ...(source !== undefined ? { source, rIter, rNextFn } : {}) };
}

function matchArray(rawList: readonly Stmt[], startIndex: number, fnBody: readonly Stmt[], cont: readonly Stmt[]): ArrayPatternSite | null {
  const site = matchArrayView(rawList, startIndex, fnBody, false, cont);
  if (site !== null) return site;
  const lead = peelableLead(rawList[startIndex]!);
  if (lead === null) return null;
  const peeled = matchArrayView(rawList, startIndex, fnBody, true, cont);
  return peeled === null ? null : { ...peeled, lead };
}

function matchArrayView(rawList: readonly Stmt[], startIndex: number, fnBody: readonly Stmt[], peel: boolean, cont: readonly Stmt[]): ArrayPatternSite | null {
  const raw0 = rawList[startIndex]!;
  if (raw0.k !== "labeled") return null;
  // §8.1 R1: view the run with its inert pc stores removed (indices unchanged).
  let list = rawList;
  if (hasPcStore(raw0.body)) {
    if (!pcStoresInert(rawList, startIndex, fnBody)) return null; // pc-tracked-region
    list = rawList.map((s, k) => (k >= startIndex && s.k === "labeled" ? { ...s, body: stripPcStores(s.body) } : s));
  }
  // §8.3: view the peelable lead out of the anchor (the caller re-checked it).
  if (peel) {
    const b0 = list[startIndex] as Extract<Stmt, { k: "labeled" }>;
    list = list.map((s, k) => (k === startIndex ? { ...b0, body: b0.body.slice(b0.body.findIndex(isBeginStmt)) } : s));
  }
  // #37634: every "dead after the run" proof below scans past `list`'s end
  // into the enclosing function's continuation (a nested list -- a
  // reconstructed IIFE's body, an `if` arm, a loop body -- is not the rest of
  // the frame). Appended at the end, so `list` indices stay valid in `ext`.
  const ext = cont.length === 0 ? list : [...list, ...cont];
  // §8.1 R5: v84/v94/v96 hoist the rest loop's step constant (`rK = 1`) into
  // the prologue's leading loads; view it out, and only accept it back as
  // the rest unit's own step register (finishRest).
  const hoisted: string[] = [];
  {
    const b0 = list[startIndex] as Extract<Stmt, { k: "labeled" }>;
    const kept: Stmt[] = [];
    let h = 0;
    for (; h < b0.body.length; h++) {
      const x = b0.body[h]!;
      const a = asIdentAssign(x);
      if (a !== null && isRegisterName(a.name) && a.value.k === "lit" && /^[0-9]+$/.test(a.value.text)) hoisted.push(a.name);
      else if (isResetStmt(x)) kept.push(x);
      else break;
    }
    if (hoisted.length > 0) list = list.map((s, k) => (k === startIndex ? { ...b0, body: [...kept, ...b0.body.slice(h)] } : s));
  }
  {
    const b0 = list[startIndex] as Extract<Stmt, { k: "labeled" }>;
    const u = unfusedFirstStep(b0.body);
    if (u !== null) list = list.map((s, k) => (k === startIndex ? { ...b0, body: u } : s));
  }
  const first = list[startIndex]!;
  if (first.k !== "labeled") return null;
  let pro = parsePrologueBlock(first.body, first.label);
  let proInit: Expr | undefined;
  let proTried = false;
  let nextFnGone = false;
  const uReads: string[] = [];
  const elements: ArrayElement[] = [];
  const sentinels: Expr[] = [];
  if (pro === null) {
    const dpro = parseDefaultedPrologueBlock(first.body, first.label);
    if (dpro !== null) {
      pro = dpro;
      proInit = dpro.init;
    } else {
      const tpro = first.k === "labeled" ? parseTriedUnit(first, null, new Set()) : null;
      if (tpro !== null) {
        pro = { source: tpro.source!, rIter: tpro.rIter!, rNextFn: tpro.rNextFn!, rawTarget: tpro.rawTarget, doneSet: tpro.doneSet, rIterNew: tpro.rIterNew, u: tpro.u };
        proInit = tpro.init;
        proTried = true;
        nextFnGone = tpro.writesNextFn;
        if (tpro.readsU !== undefined) uReads.push(tpro.readsU);
      }
    }
    if (pro === null) {
      const hpro = parseHolePrologueBlock(first.body, first.label, ext.slice(startIndex + 1));
      if (hpro === null) return null;
      if (!isUndefinedSentinel(hpro.u0, fnBody)) return null; // not-undefined-guard
      sentinels.push(hpro.u0);
      elements.push({ hole: true });
      if (hpro.secondHole === true) elements.push({ hole: true });
      pro = hpro;
    }
  }
  if (!proTried && !noPcOrTry(first.body)) return null; // pc-tracked-region
  const proResolved = elements.length === 2 && elements[1]!.hole === true;
  if (!proResolved && !isRegisterName(pro.rawTarget)) return null; // non-register-target
  if (!isUndefinedSentinel(pro.u, fnBody)) return null; // not-undefined-guard
  let prevDone = pro.doneSet;
  // `null` once the latest position is already resolved (a v98/v99 hole
  // block binds nothing, so there is no staged value pending).
  let prevStage: string | null = proResolved ? null : pro.rawTarget;
  let prevInit = proInit;
  const stages: StageCopy[] = [];
  sentinels.push(pro.u);
  let idx = startIndex + 1;
  const rIter = pro.rIter;
  const rNextFn = pro.rNextFn;
  for (;;) {
    const s = list[idx];
    if (s === undefined || s.k !== "labeled") break;
    if (nextFnGone) break; // broken-threading: a later unit after the next method was reused
    let tried: TriedResult | null = null;
    if (!noPcOrTry(s.body)) {
      // §8.9: a default wrapped in its abrupt-close try.
      const prior = new Set<string>();
      for (const [r, du] of defUse(list.slice(startIndex, idx))) if (du.defs.length > 0) prior.add(r);
      for (const e of elements) if (e.target !== undefined) prior.delete(e.target);
      tried = parseTriedUnit(s, { rIter, rNextFn, prevDone, prevStage: prevStage ?? "" }, prior);
      if (tried === null) break;
      nextFnGone = tried.writesNextFn;
      if (tried.readsU !== undefined) uReads.push(tried.readsU);
    }
    let el: ElementResult | null = tried !== null ? tried : parseElementBlock(s.body, s.label, rIter, rNextFn, prevDone, prevStage ?? "");
    if (el === null) {
      const del = parseDefaultedElementBlock(s.body, s.label, rIter, rNextFn, prevDone);
      if (del === null) {
        const hole = parseHoleBlock(s.body, s.label, rIter, rNextFn, prevDone, ext.slice(idx + 1));
        if (hole === null) break;
        if (!isUndefinedSentinel(hole.u, fnBody)) break; // not-undefined-guard
        sentinels.push(hole.u);
        if (prevStage !== null) {
          const pending = resolvePending(ext, idx, prevStage, null, prevInit);
          if (pending === null) return null; // broken-threading
          elements.push(pending);
        }
        elements.push({ hole: true });
        prevDone = hole.doneSet;
        prevStage = null;
        prevInit = undefined;
        idx++;
        continue;
      }
      el = { ...del, resolvedPrevTarget: null };
    }
    if (!isUndefinedSentinel(el.u, fnBody)) break; // not-undefined-guard
    sentinels.push(el.u);
    // Resolve the previous position now that we know whether this block's
    // own head committed it, is a hole, or is a direct-commit target
    // (`resolvePending`, BUGS.md 2026-09-02).
    if (prevStage !== null) {
      const pending = resolvePending(ext, idx, prevStage, el.resolvedPrevTarget, prevInit);
      if (pending === null) return null; // broken-threading
      elements.push(headStage(stages, prevStage, pending));
    }
    prevDone = el.doneSet;
    prevStage = el.rawTarget;
    prevInit = el.init;
    idx++;
  }
  // Close block, required in v1 (no rest support): must immediately follow.
  // It may itself carry the final position's commit at its own head — the
  // last block's own raw target is only resolved once we know whether the
  // close block staged it away, is a hole, or is direct (`resolvePending`).
  const closeStmt = list[idx];
  if (closeStmt === undefined || closeStmt.k !== "labeled") return null; // close-shape
  const rest = parseRestBlock(closeStmt.body, closeStmt.label, rIter, rNextFn, prevDone, prevStage ?? "");
  if (rest !== null && nextFnGone) return null; // broken-threading
  if (rest !== null) return finishRest(list, ext, rawList, startIndex, idx, fnBody, pro.source, elements, rIter, rNextFn, prevStage, prevInit, sentinels, rest, hoisted, stages, uReads);
  if (hoisted.length > 0) return null; // broken-threading: a constant load the pattern does not own
  const closeParse = parseCloseBlock(closeStmt.body, closeStmt.label, prevDone, prevStage ?? "", rIter);
  if (closeParse === null) return null; // close-shape
  if (!noPcOrTry(closeStmt.body)) return null;
  if (prevStage !== null) {
    const finalPending = resolvePending(ext, idx, prevStage, closeParse.resolvedPrevTarget, prevInit);
    if (finalPending === null) return null; // broken-threading
    elements.push(headStage(stages, prevStage, finalPending));
  }
  if (!threadingIntact(list.slice(startIndex, idx + 1), rIter, rNextFn)) return null; // broken-threading
  for (const el of elements) if (el.hole !== true && (el.target === undefined || !(el.rest === true ? isRegisterName(el.target) : isBindingTarget(el.target)))) return null; // non-register-target
  const endIndex = idx + 1;
  // state-escapes: none of the internal state registers may be *read* after
  // the whole unit *before being freshly redefined* — registers are
  // routinely reused for something else entirely right after (`firstTwo`'s
  // own `r0 = r2 + ":" + r1; return r0;` reuses `r0`, the iterator
  // register, as a plain scratch immediately after), so only a read that
  // would observe the *matched run's* stale value is a real escape.
  const after = ext.slice(endIndex);
  const afterLive = liveOnEntry(after); // #37732: unconditional kills only
  for (const reg of [rIter, rNextFn, ...prevDone, ...nextFnAliases(list.slice(startIndex, endIndex), rNextFn)]) {
    if (afterLive.has(reg)) return null; // state-escapes
  }
  const restore = withUReads(liveSentinels(list.slice(startIndex, endIndex), sentinels, fnBody), uReads, list.slice(startIndex, endIndex));
  if (restore === null) return null; // default-reads-body-state
  const copies = stageCopies(stages, elements, list.slice(startIndex, endIndex), afterLive, fnBody, rawList);
  if (copies === null) return null; // state-escapes
  if (runWriteEscapes(list.slice(startIndex, endIndex), afterLive, elements, [...restore, ...copies.map((c) => c.reg)])) return null; // state-escapes
  return { kind: "array", startIndex, endIndex, source: pro.source, elements, rIter, rNextFn, restore, ...(copies.length > 0 ? { copies } : {}) };
}

/** §8.1: completes an array site whose last unit is the rest block at
 *  `list[idx]` (no close block follows: the loop exhausts the iterator). */
function finishRest(list: readonly Stmt[], ext: readonly Stmt[], rawList: readonly Stmt[], startIndex: number, idx: number, fnBody: readonly Stmt[], source: Expr, elems: readonly ArrayElement[], rIter: string, rNextFn: string, prevStage: string | null, prevInit: Expr | undefined, sentinels: readonly Expr[], rest: RestResult, hoisted: readonly string[], stages0: readonly StageCopy[], uReads: readonly string[] = []): ArrayPatternSite | null {
  if (hoisted.some((h) => h !== rest.oneOutside)) return null; // broken-threading
  if (!isUndefinedSentinel(rest.u, fnBody)) return null; // not-undefined-guard
  const elements = [...elems];
  const stages = [...stages0];
  if (prevStage !== null) {
    const pending = resolvePending(ext, idx, prevStage, rest.resolvedPrevTarget, prevInit);
    if (pending === null) return null; // broken-threading
    elements.push(headStage(stages, prevStage, pending));
  }
  elements.push({ rest: true, target: rest.target });
  for (const el of elements) if (el.hole !== true && (el.target === undefined || !(el.rest === true ? isRegisterName(el.target) : isBindingTarget(el.target)))) return null; // non-register-target
  // The loop steps last, so no earlier block may rewrite rNextFn (the
  // run-relative recycle allowance does not apply): check the element
  // blocks with the loop's step appended.
  const stepMarker: Stmt = { k: "expr", expr: { k: "assign", target: { k: "ident", name: "__t" }, value: { k: "call", callee: { k: "ident", name: "__hbc_iterNext" }, args: [] } } };
  if (!threadingIntact([...list.slice(startIndex, idx), stepMarker], rIter, rNextFn)) return null; // broken-threading
  // The step register hoisted out of the rest block must provably be 1
  // within the run (every write in the earlier blocks is `= 1`).
  // It is deleted with the run, so nothing outside the run may read it.
  if (rest.oneOutside !== null) {
    const rawRun = rawList.slice(startIndex, idx + 1);
    if (!onlyWritesOne(rawList.slice(startIndex, idx), rest.oneOutside)) return null; // broken-threading
    if (identUses(fnBody, rest.oneOutside).reads !== identUses(rawRun, rest.oneOutside).reads) return null; // state-escapes
  }
  const endIndex = idx + 1;
  const afterLive = liveOnEntry(ext.slice(endIndex)); // #37732: unconditional kills only
  for (const reg of [rIter, rNextFn, ...rest.scratch, ...nextFnAliases(list.slice(startIndex, endIndex), rNextFn)]) {
    if (afterLive.has(reg)) return null; // state-escapes
  }
  const restore = withUReads(liveSentinels(list.slice(startIndex, endIndex), sentinels, fnBody), uReads, list.slice(startIndex, endIndex));
  if (restore === null) return null; // default-reads-body-state
  const copies = stageCopies(stages, elements, list.slice(startIndex, endIndex), afterLive, fnBody, rawList);
  if (copies === null) return null; // state-escapes
  if (runWriteEscapes(list.slice(startIndex, endIndex), afterLive, elements, [...restore, ...copies.map((c) => c.reg)])) return null; // state-escapes
  return { kind: "array", startIndex, endIndex, source, elements, rIter, rNextFn, restore, ...(copies.length > 0 ? { copies } : {}) };
}

/** #37634: the role-by-role state-escapes sets above miss a scratch register
 *  outside every role (a done-flag copy temp, `r9` in `skipMiddle`). Any
 *  register the run writes that the replacement neither binds (an element
 *  target) nor restores (a sentinel) must be dead in `afterLive` (the
 *  run's continuation, enclosing lists included) -- the same rule the
 *  checker re-derives independently. `<=`: a same-statement read-then-def
 *  is a real read (see `isDeadFrom`). */
function runWriteEscapes(run: readonly Stmt[], afterLive: ReadonlySet<string>, elements: readonly ArrayElement[], restore: readonly string[]): boolean {
  const kept = new Set<string>(restore);
  for (const e of elements) if (e.target !== undefined) kept.add(e.target);
  for (const [reg, d] of defUse(run)) {
    if (d.defs.length === 0 || kept.has(reg)) continue;
    if (afterLive.has(reg)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// O — object pattern.
// ---------------------------------------------------------------------------

export interface ObjectPropSite {
  readonly key: string;
  readonly target: string;
  readonly init?: Expr;
}
export interface ObjectRestSite {
  readonly excludedKeys: readonly string[];
  readonly target: string;
}
export interface ObjectPatternSite {
  readonly kind: "object";
  readonly startIndex: number;
  readonly endIndex: number;
  readonly source: Expr;
  readonly props: readonly ObjectPropSite[];
  readonly rest: ObjectRestSite | null;
}

/** `rT = rSrc.key` — a plain (unconditional) property read. */
function asPlainRead(s: Stmt, rSrc: string): { readonly target: string; readonly key: string } | null {
  const a = asIdentAssign(s);
  if (a === null || a.value.k !== "member" || a.value.computed || a.value.obj.k !== "ident" || a.value.obj.name !== rSrc) return null;
  if (a.value.prop.k !== "lit") return null;
  return { target: a.name, key: propKeyOf(a.value.prop.text) };
}
function propKeyOf(text: string): string {
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "string") return v;
  } catch {
    /* fall through */
  }
  return text;
}

/** §8.10 (destr2-1213): a default lowered WITHOUT an abrupt-close try
 *  (every v84-v96 default; HBC 98+ wrap the ones that may throw) must not
 *  throw, or the recovered pattern would close the iterator where the
 *  bytecode does not. Conservative: a literal, `undefined`, `this`, or a
 *  read of a decompiler register (`rN`/`aN`, hoisted, never in TDZ). Calls,
 *  property gets, `new`, operators and every other identifier refuse. */
function cannotThrow(e: Expr): boolean {
  if (e.k === "lit" || e.k === "this") return true;
  if (e.k !== "ident" || e.global === true) return false;
  return e.name === "undefined" || /^[ra]\d+$/.test(e.name);
}

/** Collapses the default body (between the guard and the tail `break`) into
 *  one `Expr` — the same shape `default-params`' `collapseToInit` accepts:
 *  a run of plain `expr` statements folded into a leading `seq`, the last
 *  one assigning the guarded register. */
function collapseDefault(stmts: readonly Stmt[], rT: string): Expr | null {
  if (stmts.length === 0) return null;
  const last = stmts[stmts.length - 1]!;
  const a = asIdentAssign(last);
  if (a === null || a.name !== rT) return null;
  const lead = stmts.slice(0, -1);
  if (!lead.every((s) => s.k === "expr")) return null;
  if (lead.length === 0) return a.value;
  return { k: "seq", exprs: [...lead.map((s) => (s as Extract<Stmt, { k: "expr" }>).expr), a.value] };
}

/** Tries to parse one labeled block as a run of leading plain reads off
 *  `rSrc` (possibly zero) followed by exactly one defaulted property (the
 *  guard governs the *last* read consumed). `rSrc === null` means the
 *  block's own first read establishes it. */
function parseDefaultedBlock(body: readonly Stmt[], label: string, rSrc: string | null): { readonly rSrc: string; readonly leading: readonly { readonly target: string; readonly key: string }[]; readonly guardedTarget: string; readonly guardedKey: string; readonly init: Expr; readonly u: Expr } | null {
  const reads: { readonly target: string; readonly key: string }[] = [];
  let resolvedSrc = rSrc;
  let i = 0;
  for (;;) {
    const st = body[i];
    if (st === undefined) return null;
    if (resolvedSrc !== null) {
      const r = asPlainRead(st, resolvedSrc);
      if (r !== null) {
        reads.push(r);
        i++;
        continue;
      }
    } else {
      const a = asIdentAssign(st);
      if (a !== null && a.value.k === "member" && !a.value.computed && a.value.obj.k === "ident" && a.value.prop.k === "lit") {
        resolvedSrc = a.value.obj.name;
        reads.push({ target: a.name, key: propKeyOf(a.value.prop.text) });
        i++;
        continue;
      }
      return null;
    }
    break;
  }
  if (reads.length === 0 || resolvedSrc === null) return null;
  const last = reads[reads.length - 1]!;
  const guard = asTailBreakGuard(body[i]!, label);
  if (guard === null || guard.k !== "bin" || guard.op !== "!==" || !isIdent(guard.left) || guard.left.name !== last.target) return null;
  i++;
  const rest = body.slice(i, -1);
  const tail = body[body.length - 1];
  if (tail === undefined || tail.k !== "break" || tail.label !== label) return null;
  const init = collapseDefault(rest, last.target);
  if (init === null) return null;
  return { rSrc: resolvedSrc, leading: reads.slice(0, -1), guardedTarget: last.target, guardedKey: last.key, init, u: guard.right };
}

/** `rEx = {}; rEx.k1 = 0; rEx.k2 = 0; …; rTarget = __hbc_b_copyDataProperties({}, rSrc, rEx);` */
function parseRestUnit(list: readonly Stmt[], i0: number, rSrc: string): { readonly site: ObjectRestSite; readonly next: number } | null {
  let i = i0;
  const initEx = asIdentAssign(list[i]!);
  if (initEx === null || initEx.value.k !== "object" || initEx.value.props.length !== 0) return null;
  const rEx = initEx.name;
  i++;
  const keys: string[] = [];
  while (true) {
    const s = list[i];
    if (s === undefined || s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "member") break;
    const t = s.expr.target;
    if (t.computed || t.obj.k !== "ident" || t.obj.name !== rEx) break;
    if (t.prop.k !== "lit" || s.expr.value.k !== "lit" || s.expr.value.text !== "0") break;
    keys.push(propKeyOf(t.prop.text));
    i++;
  }
  const call = asIdentAssign(list[i]!);
  if (call === null || call.value.k !== "call" || call.value.callee.k !== "ident" || call.value.callee.name !== "__hbc_b_copyDataProperties") return null;
  const args = call.value.args;
  if (args.length !== 3) return null; // 2-arg form is spread-rest's object spread
  if (args[0]!.k !== "object" || args[0]!.props.length !== 0) return null;
  if (!isIdent(args[1]!) || args[1]!.name !== rSrc) return null;
  if (!isIdent(args[2]!) || args[2]!.name !== rEx) return null;
  i++;
  return { site: { excludedKeys: keys, target: call.name }, next: i };
}

function matchObject(list: readonly Stmt[], startIndex: number, fnBody: readonly Stmt[]): ObjectPatternSite | null {
  let rSrc: string | null = null;
  const props: ObjectPropSite[] = [];
  let rest: ObjectRestSite | null = null;
  let sawDefaultOrRest = false;
  let idx = startIndex;
  for (;;) {
    const s = list[idx];
    if (s === undefined) break;
    if (rSrc !== null) {
      const plain = asPlainRead(s, rSrc);
      if (plain !== null) {
        props.push({ key: plain.key, target: plain.target });
        idx++;
        continue;
      }
    } else {
      // Bootstrap `rSrc` from a leading plain read too, not only from a
      // defaulted block's own first read (`parseDefaultedBlock` does the
      // same bootstrap for its own case) — a run may start with one or more
      // unconditional properties before the first default/rest.
      const a = asIdentAssign(s);
      if (a !== null && a.value.k === "member" && !a.value.computed && a.value.obj.k === "ident" && a.value.prop.k === "lit") {
        rSrc = a.value.obj.name;
        props.push({ key: propKeyOf(a.value.prop.text), target: a.name });
        idx++;
        continue;
      }
    }
    if (s.k === "labeled") {
      const blk = parseDefaultedBlock(s.body, s.label, rSrc);
      if (blk !== null) {
        if (rSrc !== null && blk.rSrc !== rSrc) break;
        rSrc = blk.rSrc;
        for (const r of blk.leading) props.push({ key: r.key, target: r.target });
        if (!isRegisterName(blk.guardedTarget)) return null; // non-register-target
        if (!isUndefinedSentinel(blk.u, fnBody)) return null; // not-undefined-guard
        props.push({ key: blk.guardedKey, target: blk.guardedTarget, init: blk.init });
        sawDefaultOrRest = true;
        idx++;
        continue;
      }
    }
    if (rSrc !== null && rest === null) {
      const r = parseRestUnit(list, idx, rSrc);
      if (r !== null) {
        rest = r.site;
        sawDefaultOrRest = true;
        idx = r.next;
        continue; // rest is always last (nothing legal follows it in this grammar)
      }
    }
    break;
  }
  if (rSrc === null || !sawDefaultOrRest) return null; // plain-reads-only / nothing found
  for (const p of props) if (!isRegisterName(p.target)) return null;
  // source-clobbered (§4 precondition 9): a write to `rSrc` anywhere in the
  // run other than at the very last statement is refused — `greet`'s own
  // `r2 = r2.greeting` (the last plain read, reusing `rSrc`'s register as
  // its own target) is the one legal exception (§2.5).
  // gen1-1214 (fixture 1120): the write may also sit INSIDE an earlier
  // statement — a defaulted block whose guarded target (or default init)
  // reuses `rSrc`, as a nested-object default `r: { p: z = 5 } = {}` lowers
  // (`L: { r1 = r1.r; if (r1 !== u) break L; r1 = {}; }` then `r2 = r1.p`
  // off the NEW r1) — so count every write, not just top-level ones.
  for (let k = startIndex; k < idx - 1; k++) {
    if (identUses([list[k]!], rSrc).writes > 0) return null;
  }
  const endIndex = idx;
  return { kind: "object", startIndex, endIndex, source: { k: "ident", name: rSrc }, props, rest };
}

// ---------------------------------------------------------------------------
// Driver entry point.
// ---------------------------------------------------------------------------

export type DestructureSite = ArrayPatternSite | ObjectPatternSite;
export type DestructureMatch = Match<readonly Stmt[], DestructureSite>;

/** Idempotence (PL-08): a `destructure` output statement contains none of
 *  the raw idiom's anchors, so re-scanning it never matches again. */
/** `cont`: what runs after `list` in the frame (default
 *  `continuationAfter(fnBody, list)`); the checker's rescan of a slice of
 *  `list` passes the original list's, so both views agree (#37634). */
export function match(list: readonly Stmt[], ctx: PassContext, cont?: readonly Stmt[]): DestructureMatch | null {
  const fnBody = ctx.fnBody ?? list;
  const tail = cont ?? continuationAfter(fnBody, list);
  for (let i = 0; i < list.length; i++) {
    const arr = matchArray(list, i, fnBody, tail);
    if (arr !== null) return { root: list, nodes: [list], data: arr, at: { functionIndex: ctx.functionIndex, offset: i } };
    const obj = matchObject(list, i, fnBody);
    if (obj !== null) return { root: list, nodes: [list], data: obj, at: { functionIndex: ctx.functionIndex, offset: i } };
  }
  // §8.11: a run whose tries share one close tail, matched on the list with
  // the tail inlined; every inlined handler must be one of the run's.
  for (let p = 0; p < list.length; p++) {
    const sh = inlineSharedTail(list, p);
    if (sh === null) continue;
    for (let i = 0; i <= p; i++) {
      const arr = matchArray(sh.list, i, fnBody, tail);
      if (arr === null || arr.startIndex > p || sh.hits.some((h) => h < arr.startIndex || h >= arr.endIndex)) continue;
      return { root: list, nodes: [list], data: { ...arr, shared: p }, at: { functionIndex: ctx.functionIndex, offset: i } };
    }
  }
  return null;
}

export function buildPattern(site: DestructureSite): Pattern {
  if (site.kind === "array") {
    const elements: PatternElement[] = site.elements.map((e) => (e.hole === true ? { k: "hole" } : e.rest === true ? { k: "prest", target: { k: "pid", name: e.target! } } : { k: "pel", target: { k: "pid", name: e.target! }, ...(e.init !== undefined ? { init: e.init } : {}) }));
    return { k: "parr", elements };
  }
  const propsOut: { readonly key: string; readonly value: PatternElement }[] = site.props.map((p) => ({ key: p.key, value: { k: "pel" as const, target: { k: "pid" as const, name: p.target }, ...(p.init !== undefined ? { init: p.init } : {}) } }));
  if (site.rest !== null) propsOut.push({ key: "", value: { k: "prest", target: { k: "pid", name: site.rest.target } } });
  return { k: "pobj", props: propsOut };
}

export function rewriteList(list: readonly Stmt[], site: DestructureSite): readonly Stmt[] {
  if (site.kind === "array" && site.shared !== undefined) {
    const sh = inlineSharedTail(list, site.shared);
    if (sh === null) throw new Error("destructure: shared close tail vanished between match and rewrite");
    const { shared: _, ...inner } = site;
    return rewriteList(sh.list, inner);
  }
  const pattern = buildPattern(site);
  const stmt: Stmt = { k: "expr", expr: { k: "destructure", pattern, source: site.source } };
  const restores: Stmt[] = (site.kind === "array" ? site.restore : []).map((name) => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name }, value: { k: "lit", text: "undefined" } } }) as Stmt);
  const lead = site.kind === "array" ? (site.lead ?? []) : [];
  const copies: Stmt[] = (site.kind === "array" ? (site.copies ?? []) : []).map((c) => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name: c.reg }, value: { k: "ident", name: c.from } } }) as Stmt);
  return [...list.slice(0, site.startIndex), ...lead, ...restores, stmt, ...copies, ...list.slice(site.endIndex)];
}
