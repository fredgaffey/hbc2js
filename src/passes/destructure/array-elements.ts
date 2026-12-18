// destructure array matcher: prologue, element, hole and close block parsers
// (moved verbatim from match.ts, slice M3 of the ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { asCallAssign, asCopy, asIdentAssign, asTailBreakGuard, asTupleRead, cannotThrow, collapseDefault, isDeadFrom, isIdent, isResetStmt } from "./shapes.ts";
import { exprEq, growEquivSet, parseTail, skipResets, stripFlagCopies } from "./array-tail.ts";

/** Parses one non-prologue element block's body from its start: an optional
 *  staged-commit head, the early-done guard, the shared tail, the second
 *  guard, and the commit/stage statement. `prevDone` is the tracked
 *  done-flag register from the previous block; `prevStage` is the previous
 *  block's raw tail-target register, consumed here if this block opens with
 *  `real = prevStage; prevStage = undefined;`. Returns the resolved real
 *  target for the *previous* element (only meaningful when `prevStage` was
 *  actually staged), this block's own raw tail target, the new done
 *  register, and the sentinel `u`. */
export interface ElementResult {
  readonly resolvedPrevTarget: string | null;
  readonly rawTarget: string;
  readonly doneSet: ReadonlySet<string>;
  readonly rIterNew: string;
  readonly u: Expr;
  readonly init?: Expr;
}
export function parseElementBlock(body: readonly Stmt[], label: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>, prevStage: string): ElementResult | null {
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
export function parsePrologueBlock(body: readonly Stmt[], label: string): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly source: Expr; readonly rIter: string; readonly rNextFn: string }) | null {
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
export function parseDefaultedPrologueBlock(body: readonly Stmt[], outerLabel: string): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly source: Expr; readonly rIter: string; readonly rNextFn: string; readonly init: Expr }) | null {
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
export function parseDefaultedElementBlock(body: readonly Stmt[], outerLabel: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly init: Expr }) | null {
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
export function parseHoleBlock(body: readonly Stmt[], label: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>, after: readonly Stmt[]): { readonly doneSet: ReadonlySet<string>; readonly u: Expr } | null {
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
export function parseHolePrologueBlock(body: readonly Stmt[], label: string, after: readonly Stmt[]): (Omit<ElementResult, "resolvedPrevTarget"> & { readonly source: Expr; readonly rIter: string; readonly rNextFn: string; readonly u0: Expr; readonly secondHole?: true }) | null {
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
export function threadingIntact(run: readonly Stmt[], rIter: string, rNextFn: string): boolean {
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

export function parseCloseBlock(body: readonly Stmt[], label: string, doneFinal: ReadonlySet<string>, prevStage: string, rIter: string): { readonly resolvedPrevTarget: string | null } | null {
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
