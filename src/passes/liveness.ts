// Register liveness for stage-B rungs: one module, one obvious question.
// Landing LV1 of the liveness plan (design: liveness-{A,B,C}, the hybrid):
// tier 1 `regDeadAfter` (C), tier 2 `regDeadAfterTail` / `liveAfter` (C),
// the checker oracle `edit` returning tagged violations (A), `uses` (A), and
// B's safety typing: a "dead" verdict is a branded value that only the
// all-edges analysis below can construct. No exported query takes an options
// bag or an edge subset, so no caller can ask "dead on the normal path only"
// and treat the answer as a deletion licence.
//
// LV1 is a WRAPPER over the legacy helpers in ./ast-defuse.ts, ./ast-uses.ts
// and ./ast-sites.ts (re-exported by ./ast.ts; this file never imports
// ./ast.ts: no cycle). The all-edges rule has ONE copy, `liveAfterTail` in
// ./ast-defuse.ts: `storeLiveAfter`, `regDeadAfter`,
// `regDeadAfterTail` and `liveAfter` all call it. Also wrapped:
// `newlyLiveOnEntry`, `droppedExceptionLiveWrite`, `exceptionLiveDeletion`,
// `deletedStoreLive`, `registerUses`, so every answer is the legacy answer
// by construction. Rungs import it through ../ast.ts (D12a re-export).
//
// Exception-edge-only query (design A's "throw" mode): `regThrowLive(fnBody,
// list, reg)` is exactly `exceptionLiveRegisters(fnBody, list).has(reg)`.
// About ten rung sites (method-read, optional-chain, expr-rebuild, destructure,
// object-literal-arg, array-literal) ask only that and prove the normal path
// themselves; replacing their question with `regDeadAfter` would be STRICTER
// and move goldens, so they migrate to `regThrowLive` byte-identically. It
// answers in "live" polarity on purpose: `false` means "no exception edge
// reads it", never "dead", and is not a deletion licence on its own.
import type { Stmt } from "../emit/ast.ts";
import { stmtLists } from "./ast-sites.ts";
import { registerUses, type IdentUses } from "./ast-uses.ts";
import { deletedStoreLive, droppedExceptionLiveWrite, exceptionLiveDeletion, exceptionLiveRegisters, liveAfterTail, newlyLiveOnEntry } from "./ast-defuse.ts";

// ---------------------------------------------------------------------------
// Safety typing (B). `DeadProof` has a unique-symbol brand no other module can
// name; `PROOF` is its one value and `allEdges` is the only function that
// returns it. Any partial analysis added later can only answer "maybe-live".
declare const deadBrand: unique symbol;
type DeadProof = { readonly [deadBrand]: true };
type Verdict = DeadProof | "maybe-live";
const PROOF = Object.freeze({}) as DeadProof;

/** The all-edges analysis: the value `reg` holds just before `tail` runs
 *  (`tail` standing in for the rest of `origin`) is read on no path -- not by
 *  `tail`, not by `origin`'s continuation (enclosing lists, loop re-entry,
 *  finalizers, switch fall-through, sameFrame resume re-entry), not by any
 *  handler/finalizer an exception edge out of `origin` reaches. */
function allEdges(fnBody: readonly Stmt[], origin: readonly Stmt[], tail: readonly Stmt[], reg: string): Verdict {
  checkKnown(fnBody, origin);
  return liveAfterTail(fnBody, origin, tail).has(reg) ? "maybe-live" : PROOF;
}

const isDead = (v: Verdict): boolean => v !== "maybe-live";

// ---------------------------------------------------------------------------
// Unknown lists (BUGS L1): a list not identity-reachable from `fnBody` (a
// `slice` copy, a list from an older snapshot). Legacy answers as if it had no
// continuation and no exception edge, i.e. too eagerly "dead". LV1 keeps the
// legacy answer (byte-identical) but counts the query; strict mode throws.

/** Thrown in strict mode when a query names a list `fnBody` does not contain. */
export class LivenessUnknownList extends Error {
  constructor(what = "list is not identity-reachable from fnBody (stmtLists(fnBody, { sameFrame: true }))") {
    super(`liveness: ${what}`);
    this.name = "LivenessUnknownList";
  }
}

let strict = false;
let stray = 0;
let thrown = 0;
const knownMemo = new WeakMap<readonly Stmt[], ReadonlySet<readonly Stmt[]>>();

/** Strict mode (tests only; never an env var in core code): an unknown list
 *  throws `LivenessUnknownList` instead of answering. */
export function setLivenessStrict(on: boolean): void {
  strict = on;
}

/** How many queries named an unknown list since the last reset. */
export function livenessStrayQueries(): number {
  return stray;
}

/** Strict-mode throws since the last reset (review-livefix F5): a throw in
 *  a pass's `rewrite`/`check` reaches the caller wrapped as E_PASS_CRASH (or
 *  not at all), so the sentinel counts them here, not by exception type. */
export function livenessStrictThrows(): number {
  return thrown;
}

export function resetLivenessStrayQueries(): void {
  stray = 0;
  thrown = 0;
  framed = 0;
}

function strayQuery(what?: string): void {
  stray++;
  if (strict) {
    thrown++;
    throw new LivenessUnknownList(what);
  }
}

/** prelanding-liveness 3e: `i` must name a point of `list`: -1 (entry) up to
 *  `list.length - 1` (after the last statement). Anything else (out of range,
 *  fractional, NaN) gets the legacy answer for `list.slice(i + 1)` but is a
 *  stray query (caller bug: an index from another list or a stale length). */
function checkIndex(list: readonly Stmt[], i: number): void {
  if (!(Number.isInteger(i) && i >= -1 && i < list.length)) strayQuery(`index ${i} is outside -1..${list.length - 1}`);
}

// ---------------------------------------------------------------------------
// Census hook (landing LV3; tools/passes/liveness-census.ts): a module-level
// observer, never an env var. Production never sets it, so each query pays
// one null check.

export type LivenessApi = "regDeadAfter" | "regDeadAfterTail" | "liveAfter" | "regThrowLive" | "edit";

/** One answered query. `answer`: boolean for regDeadAfter/regDeadAfterTail/
 *  regThrowLive, the set for liveAfter, the violations for edit. */
export interface LivenessQuery {
  readonly api: LivenessApi;
  readonly fnBody: readonly Stmt[];
  readonly list: readonly Stmt[];
  readonly i?: number;
  readonly tail?: readonly Stmt[];
  readonly after?: readonly Stmt[];
  readonly reg?: string;
  readonly answer: unknown;
}

let observer: ((q: LivenessQuery) => void) | null = null;

/** Census/test hook (not on the facade): called after every query with its
 *  answer; `null` turns it off. Returns the previous observer. */
export function setLivenessObserver(fn: ((q: LivenessQuery) => void) | null): ((q: LivenessQuery) => void) | null {
  const prev = observer;
  observer = fn;
  return prev;
}

// Frame roots (prelanding-liveness 3c). `applyAstPasses` (./ast.ts) names its
// per-iteration snapshot here; in strict mode every query's `fnBody` must be
// that snapshot or the body of a function nested in it (a class constructor,
// a callback: a frame of its own), never a stale snapshot or a same-frame
// sub-list passed as "fnBody" (both too eagerly "dead", like an unknown list).
// Checked in strict mode only, so production pays one assignment per site.
let frame: readonly Stmt[] | null = null;
const rootsMemo = new WeakMap<readonly Stmt[], ReadonlySet<readonly Stmt[]>>();

/** Driver hook (not on the facade): the frame root rungs are matching in,
 *  or `null` outside the driver (no check). Returns the previous value. */
export function setLivenessFrame(root: readonly Stmt[] | null): readonly Stmt[] | null {
  const prev = frame;
  frame = root;
  return prev;
}

let framed = 0;

/** Strict-mode queries made inside the driver (frame root known) since the
 *  last reset: the sentinel's proof that the root check ran at all. */
export function livenessFramedQueries(): number {
  return framed;
}

function checkRoot(fnBody: readonly Stmt[]): void {
  if (!strict || frame === null) return;
  framed++;
  if (fnBody === frame) return;
  // A separate function's liveness depends only on its own body, so any body
  // that is not a same-frame sub-list of the root is a frame of its own (this
  // includes rebuilt hypothetical bodies); only a same-frame sub-list is stray.
  let lists = rootsMemo.get(frame);
  if (lists === undefined) {
    lists = new Set(stmtLists(frame, { sameFrame: true }));
    rootsMemo.set(frame, lists);
  }
  if (lists.has(fnBody)) strayQuery();
}

function checkKnown(fnBody: readonly Stmt[], list: readonly Stmt[]): void {
  checkRoot(fnBody);
  if (list === fnBody) return;
  let known = knownMemo.get(fnBody);
  if (known === undefined) {
    known = new Set(stmtLists(fnBody, { sameFrame: true }));
    knownMemo.set(fnBody, known);
  }
  if (known.has(list)) return;
  strayQuery();
}

const frameStmtsMemo = new WeakMap<readonly Stmt[], ReadonlySet<Stmt>>();

/** prelanding-liveness 3d: every key of `edit`'s `deleted` map must be a
 *  statement of `fnBody`'s frame. The legacy helpers skip a key they cannot
 *  find (a structural copy, an older snapshot's statement), which reads as
 *  "no violation": the checker-side twin of an unknown list, counted the same
 *  way (one stray per call); strict mode throws. */
function checkDeletedKeys(fnBody: readonly Stmt[], deleted: ReadonlyMap<Stmt, string>): void {
  if (!strict || deleted.size === 0) return;
  let stmts = frameStmtsMemo.get(fnBody);
  if (stmts === undefined) {
    const out = new Set<Stmt>();
    for (const l of stmtLists(fnBody, { sameFrame: true })) for (const t of l) out.add(t);
    frameStmtsMemo.set(fnBody, (stmts = out));
  }
  for (const k of deleted.keys()) {
    if (!stmts.has(k)) {
      strayQuery();
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Tier 1.

/** May the value `reg` holds just after `list[i]` never be read? `true` only
 *  with a proof over every path: the rest of `list`, the continuation past
 *  `list`, loop re-entry, exception edges into handlers/finalizers, sameFrame
 *  resume re-entry. `i === -1` asks "on entry to `list`". `list` must be
 *  identity-reachable from `fnBody` (the driver's per-iteration snapshot). */
export function regDeadAfter(fnBody: readonly Stmt[], list: readonly Stmt[], i: number, reg: string): boolean {
  const answer = isDead(allEdges(fnBody, list, list.slice(i + 1), reg));
  checkIndex(list, i);
  if (observer !== null) observer({ api: "regDeadAfter", fnBody, list, i, reg, answer });
  return answer;
}

// ---------------------------------------------------------------------------
// Tier 2 (matchers).

/** `regDeadAfter` when the rung has already rewritten the rest of `origin`:
 *  `tail` stands for what runs after the point inside `origin`; `origin`'s
 *  continuation and exception edges still apply. */
export function regDeadAfterTail(fnBody: readonly Stmt[], origin: readonly Stmt[], tail: readonly Stmt[], reg: string): boolean {
  const answer = isDead(allEdges(fnBody, origin, tail, reg));
  if (observer !== null) observer({ api: "regDeadAfterTail", fnBody, list: origin, tail, reg, answer });
  return answer;
}

/** Every name whose value just after `list[i]` may be read.
 *  `regDeadAfter(f, l, i, r) === !liveAfter(f, l, i).has(r)` for every `r`. */
export function liveAfter(fnBody: readonly Stmt[], list: readonly Stmt[], i: number): ReadonlySet<string> {
  checkKnown(fnBody, list);
  checkIndex(list, i);
  const answer = liveAfterTail(fnBody, list, list.slice(i + 1));
  if (observer !== null) observer({ api: "liveAfter", fnBody, list, i, answer });
  return answer;
}

/** May an exception edge out of `list` carry the value `reg` holds anywhere
 *  in `list` to a handler/finalizer read? Exactly
 *  `exceptionLiveRegisters(fnBody, list).has(reg)`; the normal path is NOT
 *  considered (the caller proves it), so `false` is no deadness proof. */
export function regThrowLive(fnBody: readonly Stmt[], list: readonly Stmt[], reg: string): boolean {
  checkKnown(fnBody, list);
  const answer = exceptionLiveRegisters(fnBody, list).has(reg);
  if (observer !== null) observer({ api: "regThrowLive", fnBody, list, reg, answer });
  return answer;
}

// ---------------------------------------------------------------------------
// Checker oracle (A).

/** `exposed`: a read of `after` may now see an older value (newlyLiveOnEntry).
 *  `throw-live-drop`: a write fewer in `after` that an exception edge out of
 *  `before` carries to a handler read (droppedExceptionLiveWrite).
 *  `store-live`: a deleted store whose value a later read may see
 *  (deletedStoreLive; needs `deleted`).
 *  `throw-live-deletion`: a deleted store an exception edge carries to a
 *  handler/finalizer read (exceptionLiveDeletion; needs `deleted`). */
export type LiveViolationKind = "exposed" | "throw-live-drop" | "store-live" | "throw-live-deletion";

export interface LiveViolation {
  readonly kind: LiveViolationKind;
  readonly reg: string;
}

/** Every liveness violation of the splice `before` -> `after` (at most one
 *  per kind, each the legacy helper's first answer). `deleted` (statement of
 *  `fnBody` -> the register it stored) is the rung's own record of deleted
 *  stores; the two deletion kinds are only reported when it is given. During
 *  migration rungs filter by `kind` to what they check today. */
export function edit(fnBody: readonly Stmt[], before: readonly Stmt[], after: readonly Stmt[], deleted?: ReadonlyMap<Stmt, string>): readonly LiveViolation[] {
  checkKnown(fnBody, before);
  const out: LiveViolation[] = [];
  const push = (kind: LiveViolationKind, reg: string | null): void => {
    if (reg !== null) out.push({ kind, reg });
  };
  push("exposed", newlyLiveOnEntry(before, after));
  push("throw-live-drop", droppedExceptionLiveWrite(fnBody, before, after));
  if (deleted !== undefined) {
    checkDeletedKeys(fnBody, deleted);
    push("store-live", deletedStoreLive(fnBody, deleted));
    push("throw-live-deletion", exceptionLiveDeletion(fnBody, deleted));
  }
  if (observer !== null) observer({ api: "edit", fnBody, list: before, after, answer: out });
  return out;
}

// ---------------------------------------------------------------------------
// Counting (A).

const NO_USES: IdentUses = Object.freeze({ reads: 0, writes: 0, nested: 0 });

/** Reads/writes/nested-function mentions of `reg` in `stmts` (memoised per
 *  list object by `registerUses`). */
export function uses(stmts: readonly Stmt[], reg: string): IdentUses {
  return registerUses(stmts).get(reg) ?? NO_USES;
}
