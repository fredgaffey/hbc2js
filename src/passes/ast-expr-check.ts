// Moved verbatim from ./ast.ts (split slice A4, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).
import type { Stmt } from "../emit/ast.ts";
import type { CheckResult } from "./types.ts";
import { defUseWalk } from "./ast-defuse.ts";
import type { DefUse } from "./ast-defuse.ts";
import { effectSequence } from "./ast-effects.ts";

// `expressionOnlyCheck`'s read-before-def half only ever asks "is read
// position A before def position B" — any strictly order-preserving
// relabelling of statements answers that identically to real pre-order
// indices, so this private cache keys statements by a *persistent* float
// instead of `defUse`'s plain index: a statement kept by a rewrite (the
// reference-equal prefix/suffix below, the same split the effect-sequence
// half already computes) keeps the exact same key forever; only the
// handful of statements a splice actually replaces get a fresh key,
// interpolated strictly between their new neighbours. That turns
// "recompute def/use for the whole list every applied site" into
// "recompute it for the changed region, look up the unchanged region's
// positions from the last time they were computed" — `O(changed region)`
// amortised, not `O(list length)`, mirroring the effect-sequence half's own
// prefix/suffix trick one function down, extended with persistent state
// because (architecture sweep finding 1) unlike effects this check is a
// genuinely global property: whether a read is "before" a def depends on
// the *whole* list's order, not just the changed region's own order —
// hence "needs a global position; needs incremental state" in the QUEUE
// item this fixes. `defUse` itself (several other passes call it directly
// for real pre-order indices) is untouched; this cache is private to this
// one check.
// A single statement object can be visited by *more than one* independent
// numbering space: `stmtLists` yields every nested statement list as its
// own site (a function's top-level body *and* separately an `if`'s `then`
// body, say), and `defUse`'s positions are only meaningful relative to
// whichever `stmts` argument started that particular walk — a nested
// statement gets a different number as part of the enclosing list's walk
// than it gets when its own containing list is walked on its own. So the
// persistent key map must be scoped per numbering-space ("lineage"), not
// global by statement identity — a global `WeakMap<Stmt, number>` here
// would silently let an unrelated list's numbering clobber this one's the
// first time the two walks ever shared a statement object, which is
// exactly what `expression-only-check-differential.test.ts` caught before
// this fix landed. Each lineage's `posOf` is created once, at that
// lineage's first ("cold") call, and threaded forward by object identity
// through `keyedDefUseCache` exactly as `defUseCache`'s `Map<string,
// DefUse>` already is (`before` at generation *n*+1 is always literally the
// same array `after` was at generation *n* — `spliceList`'s `root===target`
// case returns `repl` unchanged — so a `WeakMap` keyed by list identity
// finds the previous generation's entry every time except the true start
// of a lineage).
// A name can be "read before its own first def" in `after` for a reason
// that has *nothing* to do with the current splice: register reuse (the
// same `rN` read for one purpose, then redefined later for an unrelated
// one) is a normal, harmless shape in lowered bytecode, but `defUse`'s
// "no read before the name's first def *in this list*" rule (deliberately
// conservative — it has no way to tell "harmless reuse" from "a rewrite
// broke evaluation order" apart) flags it anyway, every single time the
// *whole list* is scanned — which the original `defUse(after)` walk did on
// *every* call, so a name like this stays flagged for the entire lifetime
// of the list even though no rewrite ever touches either of its two
// occurrences. An incremental check must reproduce that "still flagged,
// forever, until something finally touches it" behaviour exactly, not just
// "is a name violating *because of this splice*" — `violating` below is
// that persistent set, carried forward by construction (a name's violation
// status among its own occurrences cannot change unless at least one of
// those occurrences sits in the touched region — proved in
// `incrementalReadBeforeDef`'s comment).
interface KeyedEntry {
  readonly du: Map<string, DefUse>;
  readonly posOf: WeakMap<Stmt, number>;
  readonly violating: ReadonlySet<string>;
}
const keyedDefUseCache = new WeakMap<readonly Stmt[], KeyedEntry>();
const KEY_GAP = 2 ** 20; // interpolation headroom; see the degenerate guard below

function isViolating({ defs, reads }: DefUse): boolean {
  if (defs.length === 0) return false; // read-only in this list: defined earlier, outside it
  const firstDef = Math.min(...defs);
  return reads.some((r) => r < firstDef);
}

function allViolations(du: Map<string, DefUse>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const [name, entry] of du) if (isViolating(entry)) out.add(name);
  return out;
}

function coldKeyedDefUse(list: readonly Stmt[]): KeyedEntry {
  const posOf = new WeakMap<Stmt, number>();
  let k = 0;
  const du = defUseWalk(list, (s) => {
    const key = k;
    k += KEY_GAP;
    posOf.set(s, key);
    return key;
  });
  const entry: KeyedEntry = { du, posOf, violating: allViolations(du) };
  keyedDefUseCache.set(list, entry);
  return entry;
}

/** Just the presence of each register name in `list` (no positions needed —
 *  callers only use the key set), for finding which names the *replaced*
 *  middle region (`before`'s side of the splice) used to touch. Bounded by
 *  the same "one pass site's own splice touches a small sub-range"
 *  assumption `expressionOnlyCheck` already relies on for the effect
 *  sequence, so this is `O(changed region)`, not `O(list length)`. */
function namesTouching(list: readonly Stmt[]): ReadonlySet<string> {
  return new Set(defUseWalk(list, () => 0).keys());
}

/** Incremental version of `for (const [name, {defs, reads}] of
 *  defUse(after)) …` — returns the first offending register name, or
 *  `null`. `head`/`tailBefore`/`tailAfter` are the reference-equal split
 *  points `expressionOnlyCheck` already found for the effect-sequence half. */
/** `dry` (the expr-rebuild prefilter, spec 02 section 9): judge a candidate
 *  `after` that will be DISCARDED without leaving any trace in the shared
 *  lineage. The mid-region walk re-keys statements `after` shares with
 *  `before` (an R1a fold's in-between statements), so a discarded `after`
 *  would otherwise corrupt `before`'s cached positions for every later
 *  check. Every key written is restored, and `after` is not cached. */
function incrementalReadBeforeDef(before: readonly Stmt[], after: readonly Stmt[], head: number, tailBefore: number, tailAfter: number, carry: boolean, dry = false, rewritten = false): string | null {
  if (!dry) return incrementalReadBeforeDefIn(before, after, head, tailBefore, tailAfter, carry, null, rewritten);
  const saved: Array<readonly [Stmt, number | undefined]> = [];
  dryWalkResult = null;
  try {
    return incrementalReadBeforeDefIn(before, after, head, tailBefore, tailAfter, carry, saved, rewritten);
  } finally {
    const { posOf } = keyedDefUseCache.get(before)!;
    const walked = dryWalkResult as DryWalk | null;
    if (walked !== null) {
      // Remember the keys the discarded walk assigned, so an accepting
      // non-dry call on the very same pair can replay them (`pendingDry`).
      const assigns: Array<readonly [Stmt, number]> = [];
      for (const [st] of saved) assigns.push([st, posOf.get(st)!]);
      dryWalkResult = { ...walked, saved, assigns };
    }
    for (let k = saved.length - 1; k >= 0; k--) {
      const [st, old] = saved[k]!;
      if (old === undefined) posOf.delete(st);
      else posOf.set(st, old);
    }
  }
}

/** What a dry incremental walk computed for `after`, captured so the
 *  expr-rebuild prefilter's accepted candidate need not be judged twice
 *  (perf2-1130): the stage-B driver runs `check` -- the same
 *  `expressionOnlyCheck`, non-dry -- on the very same `(before, after)`
 *  array pair straight after `match` returns it. Both trees are immutable
 *  and the verdict is a pure function of them; the only difference a
 *  non-dry call makes is the cache state it leaves behind, which is exactly
 *  `assigns` + `entry`, replayed by `commitPendingDry`. */
interface DryWalk {
  readonly beforeEntry: KeyedEntry;
  readonly entry: KeyedEntry;
  readonly saved: ReadonlyArray<readonly [Stmt, number | undefined]>;
  readonly assigns: ReadonlyArray<readonly [Stmt, number]>;
}
let dryWalkResult: DryWalk | null = null;
interface PendingDry extends DryWalk {
  readonly before: readonly Stmt[];
  readonly after: readonly Stmt[];
  readonly carry: boolean;
  readonly rewritten: boolean;
}
let pendingDry: PendingDry | null = null;

/** Replays an accepted dry walk as if the non-dry walk had just run, when
 *  the shared cache is provably still in the state the dry walk saw (same
 *  `before` entry, every key it touched back at its saved value). */
function commitPendingDry(p: PendingDry): boolean {
  if (keyedDefUseCache.get(p.before) !== p.beforeEntry || keyedDefUseCache.has(p.after)) return false;
  const { posOf } = p.beforeEntry;
  for (const [st, old] of p.saved) if (posOf.get(st) !== old) return false;
  for (const [st, key] of p.assigns) posOf.set(st, key);
  keyedDefUseCache.set(p.after, p.entry);
  return true;
}

function incrementalReadBeforeDefIn(before: readonly Stmt[], after: readonly Stmt[], head: number, tailBefore: number, tailAfter: number, carry: boolean, saved: Array<readonly [Stmt, number | undefined]> | null, rewritten: boolean): string | null {
  const { du: duBefore, posOf, violating: violatingBefore } = keyedDefUseCache.get(before) ?? coldKeyedDefUse(before);

  // `aKey` is deliberately `posOf(before[head])` — the *old* mid region's
  // own first statement, about to be discarded — not `posOf(before[head -
  // 1])` (the last unchanged statement itself). `defUseWalk`'s positions are
  // full pre-order, recursing into a statement's own nested bodies before
  // moving to its next sibling, so a top-level statement's *own* key is
  // smaller than everything in its own subtree; using it as the head/mid
  // boundary silently dropped every nested def/use inside the last
  // unchanged statement's own body into neither bucket (the differential
  // test caught this: a `labeled`/`if` block right before the splice point
  // lost its own `rN` reads). `before[head]` (old mid's first statement) is
  // guaranteed a bigger key than *all* of `before[head - 1]`'s subtree (the
  // walk only reaches it after finishing that whole subtree) and is
  // strictly less than everything from `before[tailBefore]` on, so it is
  // exactly the exclusive upper bound "head" needs — regardless of how
  // deeply nested `before[head - 1]` is. When `head === before.length`
  // there is no such statement (the splice is a pure append with nothing
  // after it in `before`); that one rare shape falls back to a full
  // recompute below rather than inventing a bound.
  const aKey = head < before.length ? posOf.get(before[head]!) : undefined;
  const bKey = tailAfter < after.length ? posOf.get(after[tailAfter]!) : undefined;
  // Every referenced statement is reference-shared with `before`, so its key
  // was assigned no later than `before` was itself cached (same lineage's
  // `posOf`). Defensive fallback (should be unreachable) if that invariant
  // is ever violated, and the honest fallback for the rare pure-append edge
  // case above.
  if ((head < before.length && aKey === undefined) || (tailAfter < after.length && bKey === undefined)) {
    if (saved === null) coldKeyedDefUse(after);
    return readBeforeDefBruteForceReference(before, after, carry, rewritten);
  }

  let prev = aKey;
  let degenerate = false;
  const afterMid = after.slice(head, tailAfter);
  const midDu = defUseWalk(afterMid, (s) => {
    const key = bKey === undefined ? (prev ?? -KEY_GAP) + KEY_GAP : prev === undefined ? bKey - KEY_GAP / 2 : (prev + bKey) / 2;
    if (key === prev || key === bKey) degenerate = true; // float precision exhausted (astronomically rare)
    prev = key;
    if (saved !== null) saved.push([s, posOf.get(s)]);
    posOf.set(s, key); // same lineage: append-only, never overwrites an existing statement's key
    return key;
  });
  if (degenerate) {
    // Thousands of splices landing in the exact same gap: drop the cached
    // lineage and pay one full recompute, same as a cold call for a fresh
    // list — always sound, just not `O(changed region)` this one time.
    if (saved === null) coldKeyedDefUse(after);
    return readBeforeDefBruteForceReference(before, after, carry, rewritten);
  }

  const touched = new Set<string>(midDu.keys());
  for (const name of namesTouching(before.slice(head, tailBefore))) touched.add(name);

  const merged = new Map<string, DefUse>(duBefore); // shallow: O(distinct names), not O(list length)
  for (const name of touched) {
    const bef = duBefore.get(name);
    const mid = midDu.get(name);
    const headDefs = aKey === undefined || bef === undefined ? [] : bef.defs.filter((k) => k < aKey);
    const headReads = aKey === undefined || bef === undefined ? [] : bef.reads.filter((k) => k < aKey);
    const tailDefs = bKey === undefined || bef === undefined ? [] : bef.defs.filter((k) => k >= bKey);
    const tailReads = bKey === undefined || bef === undefined ? [] : bef.reads.filter((k) => k >= bKey);
    const defs = [...headDefs, ...(mid?.defs ?? []), ...tailDefs];
    const reads = [...headReads, ...(mid?.reads ?? []), ...tailReads];
    if (defs.length === 0 && reads.length === 0) merged.delete(name);
    else merged.set(name, { defs, reads });
  }

  // `violating(after) = (violating(before) \ touched) ∪ {touched names that
  // are themselves violating in `merged`}` — a name's violation status
  // among its own occurrences only depends on the relative order of those
  // occurrences; an untouched name's occurrences are every one either in
  // `head` (unchanged, same order as `before`) or in `tail` (unchanged
  // *and* shifted together, so their order relative to each other and to
  // `head` is preserved), so its status cannot change. A touched name's
  // status is recomputed fresh above regardless of what it used to be.
  const violating = new Set<string>();
  for (const name of violatingBefore) if (!touched.has(name)) violating.add(name);
  for (const name of touched) {
    const entry = merged.get(name);
    if (entry !== undefined && isViolating(entry)) violating.add(name);
  }
  if (saved === null) keyedDefUseCache.set(after, { du: merged, posOf, violating }); // same lineage: `posOf` is carried forward, not copied
  else dryWalkResult = { beforeEntry: keyedDefUseCache.get(before)!, entry: { du: merged, posOf, violating }, saved: [], assigns: [] };
  // Only a violation the rewrite introduced refuses (docs/specs/passes/
  // 04-call-shape.md section 10, >3-argument `f.call`): a name already read
  // before its first def in `before` (a register live into this list, then
  // reassigned in it) is carried when its first def is the same statement,
  // outside the changed region. Then every read before that def is either in
  // the unchanged prefix, or (first def in the suffix) reads the live-in
  // value both before and after, with no def of the name in between.
  if (!carry) {
    for (const name of violating) return name;
    return null;
  }
  const outside = (k: number): boolean => (aKey !== undefined && k < aKey) || (bKey !== undefined && k >= bKey);
  for (const name of violating) {
    if (!touched.has(name)) {
      if (violatingBefore.has(name)) continue;
      return name;
    }
    const bef = duBefore.get(name);
    const aft = merged.get(name);
    if (violatingBefore.has(name) && bef !== undefined && aft !== undefined) {
      const fb = Math.min(...bef.defs);
      if (fb === Math.min(...aft.defs) && outside(fb)) continue;
      // Prefix-only live-in (ladder-1130): the rewrite deleted the first
      // def (a dead store), so `after`'s first def is an unchanged suffix
      // statement, and every read that precedes the first def, in `before`
      // and in `after`, lies in the unchanged prefix. The live-in value is
      // then read by exactly the same statements in both. A first def that
      // is itself rewritten stays refused (rt-fcall4).
      const fa = Math.min(...aft.defs);
      if (aKey !== undefined && bKey !== undefined && fa >= bKey && bef.reads.every((k) => k >= fb || k < aKey) && aft.reads.every((k) => k >= fa || k < aKey)) continue;
      // Rewritten first def (`carryRewrittenFirstDef`, exprpre-1130, spec 02
      // section 12): the same argument with the first def in the changed
      // middle, in both `before` and `after`. Every read ahead of it is an
      // unchanged prefix read (no def precedes it in either list), so it
      // sees the live-in value both times; a read the rewrite placed ahead
      // of the new first def outside the prefix still refuses. Opt-in: the
      // def's new VALUE is the caller's own checker's proof to make.
      if (rewritten && aKey !== undefined && fb >= aKey && fa >= aKey && bef.reads.every((k) => k >= fb || k < aKey) && aft.reads.every((k) => k >= fa || k < aKey)) continue;
    }
    return name;
  }
  return null;
}

/** From scratch: the first name `after` reads before its first def that is
 *  not carried over from `before` (the same rule `incrementalReadBeforeDef`
 *  returns by: violating in `before` too, its first def the same statement
 *  object, in the unchanged prefix or suffix). */
function readBeforeDefBruteForceReference(before: readonly Stmt[], after: readonly Stmt[], carry = true, rewritten = false): string | null {
  let head = 0;
  const minLen = Math.min(before.length, after.length);
  while (head < minLen && before[head] === after[head]) head++;
  let tb = before.length;
  let ta = after.length;
  while (tb > head && ta > head && before[tb - 1] === after[ta - 1]) {
    tb--;
    ta--;
  }
  // `defUse` positions count every statement walked (nested ones too), so the
  // prefix/suffix boundaries are taken as walk positions of the boundary
  // statements, not top-level indices.
  const walk = (list: readonly Stmt[]): { du: Map<string, DefUse>; pos: Map<Stmt, number>; end: number } => {
    let n = 0;
    const pos = new Map<Stmt, number>();
    const du = defUseWalk(list, (st) => {
      pos.set(st, n);
      return n++;
    });
    return { du, pos, end: n };
  };
  const B = walk(before);
  const A = walk(after);
  const at = (w: typeof B, list: readonly Stmt[], i: number): number => (i < list.length ? (w.pos.get(list[i]!) ?? w.end) : w.end);
  const headB = at(B, before, head);
  const tailB = at(B, before, tb);
  const tailA = at(A, after, ta);
  for (const [name, { defs, reads }] of A.du) {
    if (defs.length === 0) continue;
    const firstDef = Math.min(...defs);
    if (!reads.some((r) => r < firstDef)) continue;
    const b = B.du.get(name);
    if (carry && b !== undefined && b.defs.length > 0) {
      const fb = Math.min(...b.defs);
      const carried = b.reads.some((r) => r < fb) && ((fb < headB && firstDef === fb) || (fb >= tailB && firstDef - tailA === fb - tailB));
      if (carried) continue;
      // Prefix-only live-in (mirrors `incrementalReadBeforeDef`): head
      // positions are identical in both walks (same prefix objects).
      const prefixOnly = head < before.length && ta < after.length && firstDef >= tailA && b.reads.some((r) => r < fb) && b.reads.every((r) => r >= fb || r < headB) && reads.every((r) => r >= firstDef || r < headB);
      if (prefixOnly) continue;
      // Rewritten first def (mirrors `incrementalReadBeforeDef`).
      const rewrittenFirst = rewritten && fb >= headB && firstDef >= headB && b.reads.some((r) => r < fb) && b.reads.every((r) => r >= fb || r < headB) && reads.every((r) => r >= firstDef || r < headB);
      if (rewrittenFirst) continue;
    }
    return name;
  }
  return null;
}

/** Test-only hook: when set, `expressionOnlyCheck` also runs
 *  `readBeforeDefBruteForceReference` on every call and reports both
 *  verdicts here. `null` (the default) costs one pointer check per call and
 *  changes no behaviour. */
export let _expressionOnlyCheckDiffProbe: ((before: readonly Stmt[], after: readonly Stmt[], oldVerdict: string | null, newVerdict: string | null) => void) | null = null;

export function _setExpressionOnlyCheckDiffProbeForTests(probe: typeof _expressionOnlyCheckDiffProbe): void {
  _expressionOnlyCheckDiffProbe = probe;
}

/** §4.3's expression-only `check`: the effect sequence is unchanged, and no
 *  `rN` in `after` is read before its own first def in `after` (a rewrite
 *  must not read a register earlier than the point it is actually computed). */
export interface ExpressionOnlyOptions {
  /** Carry a read-before-def the rewrite did not introduce (default). `false`
   *  is the strict form, which refuses every fold in a list with any such
   *  register: expr-rebuild asks for it in a derived-constructor frame,
   *  whose unfolded lowering super-call, inline-new and private-fields
   *  match (docs/specs/passes/02-expr-rebuild.md, "Carried live-in reads"). */
  readonly carryLiveIn?: boolean;
  /** The candidate `after` will be discarded: leave the shared incremental
   *  def-use cache exactly as it was (spec 02 section 9's prefilter). */
  readonly dryRun?: boolean;
  /** Also carry a live-in register whose first def is itself inside the
   *  changed region of both lists, when every read ahead of it (before and
   *  after) is in the unchanged prefix. Only for a rung whose own checker
   *  independently proves the rewritten def computes the same value
   *  (expr-rebuild's `classifySite` + exact-shape re-derivation): this
   *  check alone cannot tell `r3 = 1` from `r3 = 5` (rt-fcall4). */
  readonly carryRewrittenFirstDef?: boolean;
}

export function expressionOnlyCheck(before: readonly Stmt[], after: readonly Stmt[], opts: ExpressionOnlyOptions = {}): CheckResult {
  const carry = opts.carryLiveIn ?? true;
  const rewritten = carry && opts.carryRewrittenFirstDef === true;
  const dry = opts.dryRun === true;
  const pending = pendingDry;
  pendingDry = null;
  if (!dry && pending !== null && _expressionOnlyCheckDiffProbe === null && pending.before === before && pending.after === after && pending.carry === carry && pending.rewritten === rewritten && commitPendingDry(pending)) return { ok: true };
  // `effectSequence` is concatenative (`visitStmts` is a plain left-to-right
  // walk with no state carried between statements), so
  // `effectSequence(before) === effects(before[0,h)) ++ effects(before[h,tb))
  // ++ effects(before[tb,end))`, and identically for `after` with the same
  // split points. A rewrite from this framework only ever touches a small
  // sub-range of `before` (one pass site's own splice) and leaves every
  // other statement the exact same object, so stripping the reference-equal
  // (by construction, unchanged) prefix and suffix first and comparing only
  // the differing middle is the exact same result as comparing the whole
  // list — never a looser check — for `O(changed region)` instead of
  // `O(list.length)` per check. A large bundle's module-root function can be
  // thousands of statements long with a check running per applied site;
  // before this the whole list's effect sequence (and its `JSON.stringify`)
  // was rebuilt from scratch every time (`docs/BUGS.md`'s superlinear-pass
  // row).
  let head = 0;
  const minLen = Math.min(before.length, after.length);
  while (head < minLen && before[head] === after[head]) head++;
  let tailBefore = before.length;
  let tailAfter = after.length;
  while (tailBefore > head && tailAfter > head && before[tailBefore - 1] === after[tailAfter - 1]) {
    tailBefore--;
    tailAfter--;
  }
  const eb = JSON.stringify(effectSequence(before.slice(head, tailBefore)));
  const ea = JSON.stringify(effectSequence(after.slice(head, tailAfter)));
  if (eb !== ea) return { ok: false, reason: "the rewrite changed the observable effect sequence" };
  if (dry) dryWalkResult = null;
  const violation = incrementalReadBeforeDef(before, after, head, tailBefore, tailAfter, carry, dry, rewritten);
  if (_expressionOnlyCheckDiffProbe !== null) _expressionOnlyCheckDiffProbe(before, after, readBeforeDefBruteForceReference(before, after, carry, rewritten), violation);
  if (violation !== null) return { ok: false, reason: `${violation} is read before its first def in the rewrite` };
  const walked = dryWalkResult as DryWalk | null;
  if (dry && walked !== null && _expressionOnlyCheckDiffProbe === null) pendingDry = { ...walked, before, after, carry, rewritten };
  dryWalkResult = null;
  return { ok: true };
}
