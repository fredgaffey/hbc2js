// Use counts of registers and names over stage-B statements (split out of
// ./ast-walk.ts, astwalk-split-1215, moved verbatim): `identUses`,
// `identUsesMany`, the memoised `registerUses` family and `isRegisterName`.
// Rungs never import this file (D12a): ./ast.ts re-exports the public names.
import { workCounters } from "../util/work-counters.ts";
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Expr, Pattern, PatternElement, Stmt } from "../emit/ast.ts";
import { classParts, jsxParts, propParts } from "./ast-children.ts";

// ---------------------------------------------------------------------------
// Uses of one register/name.
// ---------------------------------------------------------------------------

export interface IdentUses {
  readonly reads: number;
  readonly writes: number;
  readonly nested: number;
}

/** How `name` is used in `stmts`: read, written (the target of an `assign`,
 *  or an `init` declaring it), or reached only through a nested closure —
 *  see `IdentUses.nested` for the function-scope boundary this resolves
 *  register names against. */
export function identUses(stmts: readonly Stmt[], name: string): IdentUses {
  return identUsesMany(stmts, [name]).get(name) ?? { reads: 0, writes: 0, nested: 0 };
}

/**
 * `identUses` for many names in **one** traversal — the same counts, the same
 * function-scope boundary per name (a register name is never followed into a
 * nested `func`; any other name is, and counts there as `nested`). The
 * result has an entry for every name in `names`, zero-filled when absent.
 *
 * Exists because a rung that needs a count for every `_fnN` in a function
 * body (`fn-naming`) would otherwise walk the whole body once per name —
 * on a large bundle's global function that is hundreds of full walks of a
 * multi-megabyte tree per match, which is what made the M5 pipeline ~250x
 * slower than the baseline. `identUses` itself is
 * the single-name wrapper, so the two can never disagree.
 */
export function identUsesMany(stmts: readonly Stmt[], names: Iterable<string>): Map<string, IdentUses> {
  const wanted = new Set(names);
  // Nested `func` bodies are only worth entering when some wanted name is
  // followed in there (see `IdentUses.nested`): registers are a separate
  // frame, every other name is the same binding.
  let followNested = false;
  for (const n of wanted) if (!isRegisterName(n)) followNested = true;
  // When every wanted name is a register name, this query is a *restriction*
  // of `registerUses`: `countUses`'s traversal does not depend on `wanted`
  // at all (the predicate only gates `bump`), and both calls pass
  // `followNested = false`, so counting "these registers" and counting
  // "every register" visit exactly the same nodes and agree name for name.
  // Taking the restriction instead means the walk is paid once per list
  // identity (and carried across `expr-rebuild`'s splices by
  // `noteRegisterUsesSplice`) rather than once per caller per generation --
  // the term left at the top of the profile by part 6
  // (`a removed report`), whose callers are
  // `var-naming`/`fn-naming`'s per-site checkers and every single-name
  // `identUses` on a register.
  if (!followNested && wanted.size > 0) {
    const all = registerUses(stmts);
    const restricted = new Map<string, IdentUses>();
    // Key order is NOT guaranteed to match a cold walk: `all` may be a
    // carried map (`noteRegisterUsesSplice`, `carryFnBodyFacts`), which keeps
    // a surviving name where it first appeared before the edit and appends
    // new names at the end. Same entries, possibly different order. No
    // consumer reads this map in order; a future one must not either.
    for (const [name, u] of all) if (wanted.has(name)) restricted.set(name, u);
    for (const n of wanted) if (!restricted.has(n)) restricted.set(n, { reads: 0, writes: 0, nested: 0 });
    return restricted;
  }
  const counts = countUses(stmts, (n) => wanted.has(n), followNested);
  for (const n of wanted) if (!counts.has(n)) counts.set(n, { reads: 0, writes: 0, nested: 0 });
  return counts;
}

const registerUsesMemo = new WeakMap<readonly Stmt[], ReadonlyMap<string, IdentUses>>();

/**
 * `identUses` for **every** register name in `stmts` at once (`nested` is
 * always `0`: a register is never followed into a nested `func`), memoised
 * on the list's identity. A register absent from the map has no uses.
 *
 * Sound to memoise because stage-B lists are immutable: a rewrite builds a
 * new list (`spliceList`, every rung's `rewrite`) and never mutates one in
 * place, so a list object's counts can never go stale. This is what lets a
 * rung ask a whole-function question ("is `rX` written exactly once and
 * read exactly here?" — `expr-rebuild`'s D-b) once per driver iteration
 * instead of once per candidate: the driver hands every `match`/`check`
 * call of one iteration the same `ctx.fnBody` object, so all of them share
 * one walk.
 */
export function registerUses(stmts: readonly Stmt[]): ReadonlyMap<string, IdentUses> {
  let m = registerUsesMemo.get(stmts);
  if (m !== undefined) shadowCheckIfCarried(stmts, m);
  if (m === undefined) {
    workCounters.coldRegisterUses++;
    workCounters.coldRegisterUsesLen += stmts.length;
    _coldRegisterUsesProbe?.(stmts.length);
    m = foldStmtRegisterUses(stmts);
    registerUsesMemo.set(stmts, m);
  }
  return m;
}

/** Under `HBC2JS_PERF_SHADOW=1` (read at call time: tests set it at runtime),
 *  verify a carried memo entry against a cold walk the first time it is read,
 *  through either `registerUses` or `registerUsesIfMemoised`. */
function shadowCheckIfCarried(stmts: readonly Stmt[], m: ReadonlyMap<string, IdentUses>): void {
  if (carriedRegisterUses.has(stmts) && process.env.HBC2JS_PERF_SHADOW === "1") {
    carriedRegisterUses.delete(stmts); // verify each carried map once
    shadowCheckRegisterUses(stmts, m);
  }
}

/** Lists whose `registerUses` memo entry was derived by a splice carry
 *  (`noteRegisterUsesSplice`, `carryFnBodyFacts`) rather than walked; only
 *  read by the `HBC2JS_PERF_SHADOW=1` check. */
const carriedRegisterUses = new WeakSet<readonly Stmt[]>();

/** `HBC2JS_PERF_SHADOW=1` (design/p1-perf-plan.md section 1.3): recompute a
 *  carried map with a genuinely cold `countUses` walk (no per-statement memo)
 *  and throw `E_PASS_CRASH` on any difference. Compares entry by entry, not
 *  key order: a carry keeps a surviving name where it first appeared before
 *  the edit, and no consumer reads the map in order (`identUses`'s
 *  restriction reorders by `wanted` for the zero-filled names only). */
function shadowCheckRegisterUses(stmts: readonly Stmt[], carried: ReadonlyMap<string, IdentUses>): void {
  const fresh = countUses(stmts, isRegisterName, false);
  const bad = (name: string): never => {
    throw new Hbc2jsError(ErrorCode.E_PASS_CRASH, `HBC2JS_PERF_SHADOW: carried registerUses differs from a cold walk at ${name}: carried ${JSON.stringify(carried.get(name) ?? null)}, cold ${JSON.stringify(fresh.get(name) ?? null)}`, { section: "passes" });
  };
  for (const [name, c] of fresh) {
    const u = carried.get(name);
    if (u === undefined || u.reads !== c.reads || u.writes !== c.writes || u.nested !== c.nested) bad(name);
  }
  for (const name of carried.keys()) if (!fresh.has(name)) bad(name);
}

let _coldRegisterUsesProbe: ((length: number) => void) | undefined;
/** Test hook (P-1 F1's counted pin): called with the list length on every
 *  `registerUses` memo miss. `undefined` turns it off. */
export function _setColdRegisterUsesProbeForTests(probe: ((length: number) => void) | undefined): void {
  _coldRegisterUsesProbe = probe;
}

const stmtRegisterUsesMemo = new WeakMap<Stmt, ReadonlyMap<string, IdentUses>>();

/**
 * `registerUses([s])` for one statement, memoised on the **statement's** own
 * identity rather than a list's.
 *
 * A rewrite builds a new list out of the very same statement objects for
 * every position it did not touch (`spliceList`), so a statement's own
 * counts survive every generation of every list it is ever a member of,
 * where a list-keyed memo goes cold on each one. This is the same discipline
 * `expr-rebuild/stmt-index.ts`'s `stmtInterest` already uses, and it is what
 * makes a cold `registerUses` of a whole function body a fold of memo hits
 * (`O(statements + names)`) instead of a full tree walk.
 */
export function stmtRegisterUses(s: Stmt): ReadonlyMap<string, IdentUses> {
  let m = stmtRegisterUsesMemo.get(s);
  if (m === undefined) {
    m = countUses([s], isRegisterName, false);
    stmtRegisterUsesMemo.set(s, m);
  }
  return m;
}

/**
 * `registerUses` from scratch, as the componentwise sum of its statements'
 * own counts.
 *
 * Sound because `countUses` is a plain left-to-right accumulation with no
 * cross-statement state -- the same concatenativity `noteRegisterUsesSplice`
 * above relies on, applied one statement at a time -- and it reproduces a
 * cold walk key for key *and in the same key order*: a walk creates a name's
 * entry the first time it bumps it, which is the first statement that
 * mentions it, in list order.
 *
 * Never hands out a count object that a later fold could mutate: the first
 * statement to mention a name shares that statement's own (immutable) entry,
 * and every further contribution builds a fresh one.
 */
function foldStmtRegisterUses(stmts: readonly Stmt[]): ReadonlyMap<string, IdentUses> {
  if (stmts.length === 1) return stmtRegisterUses(stmts[0]!);
  const out = new Map<string, IdentUses>();
  for (const s of stmts) {
    for (const [name, u] of stmtRegisterUses(s)) {
      const c = out.get(name);
      if (c === undefined) out.set(name, u);
      else out.set(name, { reads: c.reads + u.reads, writes: c.writes + u.writes, nested: c.nested + u.nested });
    }
  }
  return out;
}

const ZERO_USES: IdentUses = { reads: 0, writes: 0, nested: 0 };

/**
 * `registerUses(stmts)` **only if it is already memoised** — never a fresh
 * walk, `undefined` otherwise. For a caller that has a second, independent
 * way to answer its question (`expr-rebuild`'s `isDeadAfter`: D-b's
 * whole-function counts *or* a local liveness scan, an `||` of two pure
 * predicates) this is what makes "try the cheap one first" honest: the
 * counts are cheap only when the map has already been paid for, and asking
 * for it unconditionally would turn a bounded scan into a whole-list walk
 * on every site where the scan alone would have sufficed.
 */
export function registerUsesIfMemoised(stmts: readonly Stmt[]): ReadonlyMap<string, IdentUses> | undefined {
  const m = registerUsesMemo.get(stmts);
  if (m !== undefined) shadowCheckIfCarried(stmts, m);
  return m;
}

/**
 * Carry `registerUses` across one already-proven splice, instead of letting
 * the next caller rebuild it from scratch.
 *
 * The caller must have proven, position by position, that `after` is
 * `before` with the window `[lo, hiBefore)` replaced by `[lo, hiAfter)` and
 * every other position unchanged (`expr-rebuild/check.ts`'s
 * `verifyExpectedShape` does exactly that, before calling this).
 * `beforeMid`/`afterMid` are `registerUses` of those two windows — the same
 * two maps `registerUseDelta` needs anyway, so this costs no extra walk.
 *
 * `countUses` is a plain left-to-right accumulation with no cross-statement
 * state, so `registerUses` is concatenative: writing `before = pre ++
 * beforeMid ++ post` and `after = pre ++ afterMid ++ post` for the same
 * `pre`/`post`, `uses(after) = uses(before) - uses(beforeMid) +
 * uses(afterMid)` componentwise, the `pre`/`post` terms cancelling exactly.
 * That is the identity `registerUseDelta` already relies on, applied to
 * every name at once rather than to one register.
 *
 * Cost: `O(distinct register names)` for the shallow map copy plus the two
 * windows the caller already computed — never `O(list.length)`. Without it,
 * every applied site gives the edited list a fresh array identity, so the
 * next driver iteration's `registerUses(ctx.fnBody)` is a cold whole-list
 * walk: a `Theta(sites x list.length)` term worth ~40% of the CPU on a
 * module-root-shaped function (`docs/BUGS.md`'s superlinear-pass row,
 * part 5; `a removed report`).
 *
 * A no-op when `before`'s own map was never memoised (nothing to derive
 * from) or `after`'s already is. Never mutates a cached entry in place: the
 * shallow copy shares the unchanged names' count objects, and every changed
 * name gets a fresh one.
 */
export function noteRegisterUsesSplice(before: readonly Stmt[], after: readonly Stmt[], beforeMid: ReadonlyMap<string, IdentUses>, afterMid: ReadonlyMap<string, IdentUses>): void {
  // Recorded unconditionally: when `before` is a nested list, the driver
  // applies this same window to the whole function (`carryFnBodyFacts`),
  // which consumes and clears the slot on every splice.
  lastSpliceWindow = { before, after, beforeMid, afterMid };
  const base = registerUsesMemo.get(before);
  if (base === undefined || registerUsesMemo.has(after)) return;
  registerUsesMemo.set(after, applyUsesDelta(base, beforeMid, afterMid));
  carriedRegisterUses.add(after);
}

/** The window the most recent `noteRegisterUsesSplice` proved, for the
 *  driver's `carryFnBodyFacts` right after it splices that same `after`.
 *  A single slot, read and cleared on every splice, never a map: a map keyed
 *  on `after` holding `before` strongly chained every earlier generation of
 *  the edited list alive (each `before` was the previous `after` key) until
 *  the function's final body died -- unbounded memory on a long fold run.
 *  The slot holds at most one window, only until the next splice. */
let lastSpliceWindow: { readonly before: readonly Stmt[]; readonly after: readonly Stmt[]; readonly beforeMid: ReadonlyMap<string, IdentUses>; readonly afterMid: ReadonlyMap<string, IdentUses> } | undefined;

/** Test hook: whether a splice window is currently held (finding 1's pin). */
export function _hasPendingSpliceWindowForTests(): boolean {
  return lastSpliceWindow !== undefined;
}

/**
 * P-1 F1 (design/p1-perf-plan.md): carry the whole function's `registerUses`
 * across a splice of a **nested** list. `noteRegisterUsesSplice` keys on the
 * edited list, so on its own it only helps when that list is `fnBody`; for a
 * fold inside an `if`/loop/`try`/`switch`/`labeled` body the driver's
 * `spliceList` makes a fresh `fnBody` that no memo knows, and the next
 * iteration paid a cold whole-function walk.
 *
 * Exact for the same reason the root carry is: `countUses` sums left to
 * right and enters every same-frame sub-list `spliceList` can reach (the
 * compound bodies and the `sameFrame` resume closure; never another `func`),
 * so with `list` replaced by `after` at exactly one place (`hits === 1`) and
 * `after` = `list` with one proven window edit, `uses(next) = uses(current) -
 * uses(beforeMid) + uses(afterMid)`. Any other case (no recorded window, a
 * window recorded for a different `list`/`after`, zero or several occurrences, no
 * warm base, or `next` already known) leaves the memo cold, which is always
 * correct.
 */
export function carryFnBodyFacts(current: readonly Stmt[], next: readonly Stmt[], list: readonly Stmt[], after: readonly Stmt[], hits: number): void {
  const win = lastSpliceWindow;
  lastSpliceWindow = undefined; // consumed by every splice, root or nested
  if (list === current || hits !== 1) return; // root edits: `noteRegisterUsesSplice` already did it
  if (win === undefined || win.after !== after || win.before !== list) return;
  const base = registerUsesMemo.get(current);
  if (base === undefined || registerUsesMemo.has(next)) return;
  registerUsesMemo.set(next, applyUsesDelta(base, win.beforeMid, win.afterMid));
  carriedRegisterUses.add(next);
}

/** `base - beforeMid + afterMid`, componentwise, as a fresh map that shares
 *  the unchanged names' count objects. */
function applyUsesDelta(base: ReadonlyMap<string, IdentUses>, beforeMid: ReadonlyMap<string, IdentUses>, afterMid: ReadonlyMap<string, IdentUses>): ReadonlyMap<string, IdentUses> {
  const next = new Map<string, IdentUses>(base);
  const touched = new Set<string>(beforeMid.keys());
  for (const name of afterMid.keys()) touched.add(name);
  for (const name of touched) {
    const b = base.get(name) ?? ZERO_USES;
    const m = beforeMid.get(name) ?? ZERO_USES;
    const a = afterMid.get(name) ?? ZERO_USES;
    const reads = b.reads - m.reads + a.reads;
    const writes = b.writes - m.writes + a.writes;
    const nested = b.nested - m.nested + a.nested;
    // `countUses` only ever creates an entry when it bumps one, so a cold
    // walk never yields an all-zero entry either — deleting keeps the
    // derived map key-for-key identical to a cold `registerUses(after)`.
    if (reads === 0 && writes === 0 && nested === 0) next.delete(name);
    else next.set(name, { reads, writes, nested });
  }
  return next;
}

/** The one traversal behind `identUses`/`identUsesMany`/`registerUses`:
 *  counts every name `wanted` accepts; enters nested `func` bodies only when
 *  `followNested`, and even then never credits a register name there. */
function countUses(stmts: readonly Stmt[], wanted: (name: string) => boolean, followNested: boolean): Map<string, IdentUses> {
  const counts = new Map<string, { reads: number; writes: number; nested: number }>();
  const bump = (name: string, inNested: boolean, isWrite: boolean): void => {
    if (!wanted(name)) return;
    let c = counts.get(name);
    if (c === undefined) {
      c = { reads: 0, writes: 0, nested: 0 };
      counts.set(name, c);
    }
    if (inNested) {
      if (!isRegisterName(name)) c.nested++;
    } else if (isWrite) c.writes++;
    else c.reads++;
  };
  const visitExpr = (e: Expr, inNested: boolean): void => {
    switch (e.k) {
      case "ident":
        bump(e.name, inNested, false);
        return;
      case "assign":
        if (e.target.k === "ident") bump(e.target.name, inNested, true);
        else visitExpr(e.target, inNested);
        visitExpr(e.value, inNested);
        return;
      case "member":
        visitExpr(e.obj, inNested);
        if (e.computed) visitExpr(e.prop, inNested);
        return;
      case "call":
      case "new":
        visitExpr(e.callee, inNested);
        e.args.forEach((a) => visitExpr(a, inNested));
        return;
      case "bin":
      case "logical":
        visitExpr(e.left, inNested);
        visitExpr(e.right, inNested);
        return;
      case "unary":
        visitExpr(e.arg, inNested);
        return;
      case "cond":
        visitExpr(e.test, inNested);
        visitExpr(e.then, inNested);
        visitExpr(e.else, inNested);
        return;
      case "array":
        e.elements.forEach((x) => visitExpr(x, inNested));
        return;
      case "object":
        e.props.forEach((p) => propParts(p).forEach((x) => visitExpr(x, inNested)));
        return;
      case "spread": // F17
        visitExpr(e.arg, inNested);
        return;
      case "optmember": // F18 (bench 2026-11-24: an `r?.x` read was invisible here)
        visitExpr(e.obj, inNested);
        if (e.computed) visitExpr(e.prop, inNested);
        return;
      case "optcall": // F18
        visitExpr(e.callee, inNested);
        for (const a of e.args) visitExpr(a, inNested);
        return;
      case "await": // F25-1
        visitExpr(e.arg, inNested);
        return;
      case "yield":
        if (e.arg !== null) visitExpr(e.arg, inNested);
        return;
      case "seq":
        e.exprs.forEach((x) => visitExpr(x, inNested));
        return;
      case "template": // F14
        e.exprs.forEach((x) => visitExpr(x, inNested));
        return;
      case "tagged": // F14
        visitExpr(e.tag, inNested);
        visitExpr(e.quasi, inNested);
        return;
      case "jsx": // D20
        jsxParts(e).forEach((x) => visitExpr(x, inNested));
        if (e.tagDisplay !== undefined) visitExpr(e.tagDisplay, inNested); // printed in place of the tag (walkaudit-1130)
        return;
      case "destructure": {
        // Sweep 2026-11-24 S3: a pattern default can assign a register
        // (`groups: r3 = (r2 = new Array(1), r4 = [...], r2[0] = r4, r2)`);
        // invisible here, F26 (`hoistRegisterInits`) turned a LATER
        // `r4 = a1` into `let r4 = a1`, and the default then read `r4` in
        // its TDZ. Source first, then each element in pattern order: its
        // default, then the binding it writes.
        visitExpr(e.source, inNested);
        const pat = (p: Pattern): void => {
          if (p.k === "pid") bump(p.name, inNested, true);
          else if (p.k === "parr") p.elements.forEach(el);
          else p.props.forEach((x) => el(x.value));
        };
        const el = (x: PatternElement): void => {
          if (x.k === "hole") return;
          if (x.k === "pel" && x.init !== undefined) visitExpr(x.init, inNested);
          pat(x.target);
        };
        pat(e.pattern);
        return;
      }
      case "class": // F24-1: a member value is the `func` expression it is.
        classParts(e).forEach((x) => visitExpr(x, inNested));
        for (const m of e.members) if (m.value !== null && m.kind !== "field") visitExpr(m.value, inNested);
        return;
      case "func":
        // `sameFrame` (see `Expr`'s `func` doc, `src/emit/ast.ts`): the
        // generator/async resume closure is not a second Hermes function —
        // it is this frame's own state machine, sharing its registers — so
        // it is transparent to `countUses`: visited with `inNested`
        // unchanged, register names included, exactly like any other
        // statement in this same list.
        if (e.sameFrame === true) {
          for (const param of e.params) if (param.init !== undefined) visitExpr(param.init, inNested);
          visitStmts(e.body, inNested);
          return;
        }
        // Otherwise a separate register frame (see `IdentUses.nested`'s
        // doc): a register name can never be the same binding in there, so
        // skip it entirely rather than let a coincidentally-same-numbered
        // local count as a "nested" use of this frame's `name`. A param
        // default runs in that same nested frame (it is per-call, not
        // per-definition — see `effectSequence`'s `func` case), never this
        // one's, so it follows the exact same rule as the body.
        if (followNested) {
          for (const param of e.params) if (param.init !== undefined) visitExpr(param.init, true);
          visitStmts(e.body, true);
        }
        return;
      default:
        return; // lit, this, argumentsObject
    }
  };
  const visitStmts = (list: readonly Stmt[], inNested: boolean): void => {
    for (const s of list) {
      switch (s.k) {
        case "expr":
          visitExpr(s.expr, inNested);
          break;
        case "init":
          bump(s.name, inNested, true);
          visitExpr(s.value, inNested);
          break;
        case "if":
          visitExpr(s.test, inNested);
          visitStmts(s.then, inNested);
          visitStmts(s.else, inNested);
          break;
        case "while":
          if (s.test !== undefined) visitExpr(s.test, inNested);
          visitStmts(s.body, inNested);
          break;
        case "do-while":
          visitExpr(s.test, inNested);
          visitStmts(s.body, inNested);
          break;
        case "for":
          if (s.init !== null) visitExpr(s.init, inNested);
          visitExpr(s.test, inNested);
          if (s.update !== null) visitExpr(s.update, inNested);
          visitStmts(s.body, inNested);
          break;
        case "for-in":
        case "for-of":
          // `left` is the loop's own binding — a declaration site, same as
          // `init`'s name, not a read of whatever it held before.
          if (s.left.k === "ident") bump(s.left.name, inNested, true);
          else visitExpr(s.left, inNested);
          visitExpr(s.right, inNested);
          visitStmts(s.body, inNested);
          break;
        case "labeled":
          visitStmts(s.body, inNested);
          break;
        case "return":
          if (s.arg !== null) visitExpr(s.arg, inNested);
          break;
        case "throw":
          visitExpr(s.arg, inNested);
          break;
        case "try":
          visitStmts(s.block, inNested);
          visitStmts(s.handler, inNested);
          visitStmts(s.finalizer ?? [], inNested); // spec 30
          break;
        case "switch":
          visitExpr(s.disc, inNested);
          for (const c of s.cases) {
            if (c.test !== null) visitExpr(c.test, inNested);
            visitStmts(c.body, inNested);
          }
          break;
        case "classdecl": // F24-1
          visitExpr(s.value, inNested);
          break;
        case "func":
          // Same boundary as the `Expr` "func" case above.
          if (followNested) {
            for (const param of s.params) if (param.init !== undefined) visitExpr(param.init, true);
            visitStmts(s.body, true);
          }
          break;
        case "iife":
          visitStmts(s.body, inNested);
          break;
        default:
          break; // decl, break, continue, directive, comment, raw
      }
    }
  };
  visitStmts(stmts, false);
  return counts;
}

// F15 (docs/specs/passes/19-reg-split.md §3.1): a register name is `rN` or,
// once `reg-split` has split a multi-web register, `rN_j` (`j` >= 2, one
// suffix, the web's 1-based ordinal) — never a second suffix, never on `j`
// alone. Every consumer below (`defUse`/`identUses`/`registerUses`/
// `effectSequence`/the F10 finaliser) already keys off `isRegisterName`, so
// widening this one regex is the pass's entire framework surface: a split
// name is still "just a scratch slot", still frame-local, still dropped by
// F10 when dead.
const REG_RE = /^r\d+(?:_\d+)?$/;

/** `true` for a Hermes register name (`r0`, `r17`, …) or a `reg-split`-made
 *  web variable (`r0_2`, `r17_3`, …) — the only names `defUse`/
 *  `effectSequence` treat as "just a scratch slot" rather than a visible
 *  binding. Exported so `src/passes/index.ts`'s F10 finaliser (which needs
 *  the same test to decide which of a function's leading `decl let r0…rN`
 *  are still live) does not duplicate it. */
export function isRegisterName(name: string): boolean {
  return REG_RE.test(name);
}
