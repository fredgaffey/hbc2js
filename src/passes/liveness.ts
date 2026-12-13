// Register liveness for stage-B rungs: one module, one obvious question.
// Landing LV1 of the liveness plan (design: liveness-{A,B,C}, the hybrid):
// tier 1 `regDeadAfter` (C), tier 2 `regDeadAfterTail` / `liveAfter` (C),
// the checker oracle `edit` returning tagged violations (A), `uses` (A), and
// B's safety typing: a "dead" verdict is a branded value that only the
// all-edges analysis below can construct. No exported query takes an options
// bag or an edge subset, so no caller can ask "dead on the normal path only"
// and treat the answer as a deletion licence.
//
// LV1 is a WRAPPER over the legacy helpers in ./ast.ts (`storeLiveAfter`,
// `continuationAfter`, `exceptionLiveRegisters`, `liveOnEntry`,
// `newlyLiveOnEntry`, `droppedExceptionLiveWrite`, `exceptionLiveDeletion`,
// `deletedStoreLive`, `registerUses`), so every answer is the legacy answer
// by construction. Rungs import it through ../ast.ts (D12a re-export).
import type { Stmt } from "../emit/ast.ts";
import {
  continuationAfter,
  deletedStoreLive,
  droppedExceptionLiveWrite,
  exceptionLiveDeletion,
  exceptionLiveRegisters,
  liveOnEntry,
  newlyLiveOnEntry,
  registerUses,
  stmtLists,
  type IdentUses,
} from "./ast-walk.ts";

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
  if (liveOnEntry([...tail, ...continuationAfter(fnBody, origin)]).has(reg)) return "maybe-live";
  if (exceptionLiveRegisters(fnBody, origin).has(reg)) return "maybe-live";
  return PROOF;
}

const isDead = (v: Verdict): boolean => v !== "maybe-live";

// ---------------------------------------------------------------------------
// Unknown lists (BUGS L1): a list not identity-reachable from `fnBody` (a
// `slice` copy, a list from an older snapshot). Legacy answers as if it had no
// continuation and no exception edge, i.e. too eagerly "dead". LV1 keeps the
// legacy answer (byte-identical) but counts the query; strict mode throws.

/** Thrown in strict mode when a query names a list `fnBody` does not contain. */
export class LivenessUnknownList extends Error {
  constructor() {
    super("liveness: list is not identity-reachable from fnBody (stmtLists(fnBody, { sameFrame: true }))");
    this.name = "LivenessUnknownList";
  }
}

let strict = false;
let stray = 0;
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

export function resetLivenessStrayQueries(): void {
  stray = 0;
}

function checkKnown(fnBody: readonly Stmt[], list: readonly Stmt[]): void {
  if (list === fnBody) return;
  let known = knownMemo.get(fnBody);
  if (known === undefined) {
    known = new Set(stmtLists(fnBody, { sameFrame: true }));
    knownMemo.set(fnBody, known);
  }
  if (known.has(list)) return;
  stray++;
  if (strict) throw new LivenessUnknownList();
}

// ---------------------------------------------------------------------------
// Tier 1.

/** May the value `reg` holds just after `list[i]` never be read? `true` only
 *  with a proof over every path: the rest of `list`, the continuation past
 *  `list`, loop re-entry, exception edges into handlers/finalizers, sameFrame
 *  resume re-entry. `i === -1` asks "on entry to `list`". `list` must be
 *  identity-reachable from `fnBody` (the driver's per-iteration snapshot). */
export function regDeadAfter(fnBody: readonly Stmt[], list: readonly Stmt[], i: number, reg: string): boolean {
  return isDead(allEdges(fnBody, list, list.slice(i + 1), reg));
}

// ---------------------------------------------------------------------------
// Tier 2 (matchers).

/** `regDeadAfter` when the rung has already rewritten the rest of `origin`:
 *  `tail` stands for what runs after the point inside `origin`; `origin`'s
 *  continuation and exception edges still apply. */
export function regDeadAfterTail(fnBody: readonly Stmt[], origin: readonly Stmt[], tail: readonly Stmt[], reg: string): boolean {
  return isDead(allEdges(fnBody, origin, tail, reg));
}

/** Every name whose value just after `list[i]` may be read.
 *  `regDeadAfter(f, l, i, r) === !liveAfter(f, l, i).has(r)` for every `r`. */
export function liveAfter(fnBody: readonly Stmt[], list: readonly Stmt[], i: number): ReadonlySet<string> {
  checkKnown(fnBody, list);
  const out = new Set(liveOnEntry([...list.slice(i + 1), ...continuationAfter(fnBody, list)]));
  for (const r of exceptionLiveRegisters(fnBody, list)) out.add(r);
  return out;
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
    push("store-live", deletedStoreLive(fnBody, deleted));
    push("throw-live-deletion", exceptionLiveDeletion(fnBody, deleted));
  }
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
