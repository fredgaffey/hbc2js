// destructure array matcher: the shared iterNext/done tail parser (moved
// verbatim from match.ts, slice M2 of the ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { isRegisterName } from "../ast.ts";
import { asCallAssign, asCopy, asIdentAssign, asTupleRead, isIdent, isResetStmt } from "./shapes.ts";

/** Consumes the shared "iterNext -> value, new-iterator -> done" tail that
 *  both the prologue block and every later element block end with, starting
 *  at `body[i]`. Returns the raw value register, the final done register
 *  (after any copy-chain re-threading), and the next index — or `null` if
 *  the shape does not match. `rIter`/`rNextFn` are the tracked state
 *  registers; `u` is the tracked undefined-sentinel expression (a register
 *  name or `undefined` literal) once known, or `null` before the first
 *  `=== u` comparison establishes it. */
export interface TailResult {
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
export function skipResets(body: readonly Stmt[], i: number): number {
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
export function growEquivSet(body: readonly Stmt[], i: number, set: Set<string>): number {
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
export function exprEq(a: Expr, b: Expr): boolean {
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
export function stripFlagCopies(stmts: readonly Stmt[], set: Set<string>): readonly Stmt[] {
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
export function parseTail(body: readonly Stmt[], i0: number, rIter: string, rNextFn: string, allowDiscard = false): TailResult | null {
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
