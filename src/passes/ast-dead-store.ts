// Moved verbatim from ./ast.ts (split slice A3, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).
import type { Stmt } from "../emit/ast.ts";
import { spliceList, stmtLists } from "./ast-sites.ts";
import { identUses } from "./ast-uses.ts";
import { exceptionLiveRegisters } from "./ast-defuse.ts";

/** Stores to `reg` whose value can never be read: a store whose value is a
 *  call and whose very next statement in the SAME list is an unconditional
 *  `throw`. Hermes emits exactly one of these per constructor that
 *  brand-checks itself -- `r1 = __hbc_b_throwTypeError("Cannot initialize
 *  private field twice."); throw new Error("hbc2js: unreachable");` -- and the
 *  store is pure noise there: the helper never returns. Counting them lets a
 *  rung that substitutes `this` for `reg` keep its writes guard exact and
 *  demote each dead store to a bare expression statement, which is what keeps
 *  the substituted body legal JS (`this = f` is not). Shared by `ctor-this`
 *  (R-CT3) and `super-call` (R-SC4), which meet the same Hermes-emitted shape
 *  in a base and in a derived constructor respectively.
 */
export function deadCallStores(body: readonly Stmt[], reg: string): number {
  let n = 0;
  for (const list of stmtLists(body)) {
    for (let i = 0; i < list.length; i++) {
      const st = list[i]!;
      const value = st.k === "init" && st.name === reg ? st.value : st.k === "expr" && st.expr.k === "assign" && st.expr.target.k === "ident" && st.expr.target.name === reg ? st.expr.value : null;
      if (value === null || value.k !== "call") continue;
      if (list[i + 1]?.k === "throw") n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Dead register stores (shared by globalthis-dead-store R11 and
// hermes-internal-dead-store R18).
// ---------------------------------------------------------------------------

export interface DeadStoreAnalysis {
  /** Every statement this rung deletes, by identity. Empty means "no site". */
  readonly deadStores: ReadonlySet<Stmt>;
  /** `deadStores`, plus the register name each one wrote — for `check`. */
  readonly deadRegisters: ReadonlyMap<Stmt, string>;
}

/**
 * "Is `reg`'s value, as stored by the candidate at `list[fromIndex - 1]`,
 * ever read before something redefines it?" — a purely local, position-
 * sensitive scan of `list[fromIndex..]`, the same shape of question
 * `expr-rebuild`'s own R1b deadness rule asks (`isDeadAfter`/D-a there),
 * needed here for exactly the reason expr-rebuild's own check cannot
 * answer it for us: this rung looks at the function *after*
 * `global-access` has already folded the guarded read away, so a
 * whole-function "is `reg` read anywhere at all" count (D-b's shortcut)
 * can be fooled by a read that belongs to a *later*, unrelated write of
 * the same register (Hermes reuses a dead register for the next unrelated
 * value — the same reuse `global-access`'s own `isProvenGlobal` and
 * `reg-split`'s webs both already model) rather than to this one.
 *
 * - A read of `reg` anywhere in a scanned statement (`identUses([s], reg)
 *   .reads > 0`, which already recurses into that statement's own nested
 *   lists): "not-dead" — the store's value really does reach a read.
 * - A write with no accompanying read: "dead" when it is exactly the plain
 *   top-level shape `reg = …` / `let reg = …` (an unconditional
 *   redefinition — nothing between the candidate and here read the old
 *   value, so it never will), else "unknown" — a write buried in a
 *   branch/loop does not *prove* every path redefines `reg`, and this
 *   scan has no reachability analysis to settle it (§4 condition 6 of
 *   `global-access` names the same limit for the same reason).
 * - No mention of `reg` at all in a scanned statement: transparent, keep
 *   scanning.
 * - Reaching the end of `list`: "dead" when `list` is the function's own
 *   top-level body (`isFnBody`) — there is nothing left to reach.
 *   Otherwise "unknown": whatever follows the enclosing block might still
 *   read the old value, and this scan does not look past `list`'s own end.
 */
/** Can control leave the list that holds `s` through `s` by a `break` or
 *  `continue` whose target is not inside `s` itself? (`return`/`throw` are
 *  the caller's business; a `raw` statement is opaque, so it counts.) */
function leavesList(s: Stmt): boolean {
  const labels: string[] = [];
  const list = (l: readonly Stmt[], loops: number, switches: number): boolean => l.some((t) => one(t, loops, switches));
  const one = (t: Stmt, loops: number, switches: number): boolean => {
    switch (t.k) {
      case "break":
        return t.label === null ? loops + switches === 0 : !labels.includes(t.label);
      case "continue":
        return t.label === null ? loops === 0 : !labels.includes(t.label);
      case "raw":
        return true;
      case "if":
        return list(t.then, loops, switches) || list(t.else, loops, switches);
      case "labeled": {
        labels.push(t.label);
        const r = list(t.body, loops, switches);
        labels.pop();
        return r;
      }
      case "while":
      case "do-while":
      case "for":
      case "for-in":
      case "for-of": {
        if (t.label !== null) labels.push(t.label);
        const r = list(t.body, loops + 1, switches);
        if (t.label !== null) labels.pop();
        return r;
      }
      case "switch":
        return t.cases.some((c) => list(c.body, loops, switches + 1));
      case "try":
        return list(t.block, loops, switches) || list(t.handler, loops, switches) || list(t.finalizer ?? [], loops, switches);
      default:
        return false;
    }
  };
  return one(s, 0, 0);
}

type LocalVerdict = "dead" | "not-dead" | "unknown";

function isDeadLocally(list: readonly Stmt[], fromIndex: number, reg: string, isFnBody: boolean, exitIsDead = false): LocalVerdict {
  for (let m = fromIndex; m < list.length; m++) {
    const s = list[m]!;
    const u = identUses([s], reg);
    if (u.reads > 0) return "not-dead";
    // A statement that can jump out of `list` (a `break`/`continue` whose
    // target encloses `list`) is a path that skips everything after it, so a
    // later plain write no longer proves the store dead (torture s4
    // parseHarborMeadow_mn: `break L0` past the register's reuse).
    if (leavesList(s)) return "unknown";
    if (u.writes > 0) {
      const isPlainWrite = (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg) || (s.k === "init" && s.name === reg);
      return isPlainWrite ? "dead" : "unknown";
    }
    // `exitIsDead` (the caller has proved the function has no `try`, so no
    // `finally`/`catch` can observe the register after this): a `return` or
    // `throw` that does not read `reg` leaves the frame for good.
    if (exitIsDead && (s.k === "return" || s.k === "throw")) return "dead";
  }
  return isFnBody ? "dead" : "unknown";
}

/** Which statement shape a dead-store rung may delete: `list[k]` is a store
 *  of an effect-free value into register `reg`, or null. Positional so a
 *  recogniser can prove a register's value from the statement before it. */
export type StoreRecogniser = (list: readonly Stmt[], k: number) => { readonly reg: string } | null;

/** `analyze`'s scan with the store shape as a parameter — shared with
 *  `hermes-internal-dead-store` (R18), whose stores are equally effect-free. */
export function analyzeWith(fnBody: readonly Stmt[], recognise: StoreRecogniser, opts: { readonly exitIsDead?: boolean } = {}): DeadStoreAnalysis {
  const deadStores = new Set<Stmt>();
  const deadRegisters = new Map<Stmt, string>();
  // `sameFrame`: the resume closure's lists too (Pass.sameFrame). A list in
  // there is never `fnBody`, so reaching its end is "unknown" (a later
  // resume may read the register) and only the whole-function read count,
  // which already sees through the closure, can call the store dead. For the
  // same reason `exitIsDead` never applies inside one: a `return` there ends
  // one resume, not the frame.
  const lists = stmtLists(fnBody, { sameFrame: true });
  const ownLists = new Set(stmtLists(fnBody));
  const exitIsDead = opts.exitIsDead === true && !lists.some((l) => l.some((s) => s.k === "try"));
  for (const list of lists) {
    const isFnBody = list === fnBody;
    for (let k = 0; k < list.length; k++) {
      const s = list[k]!;
      const store = recognise(list, k);
      if (store === null) continue;
      // liveaudit-1130: inside a `try` block the plain overwrite that
      // `isDeadLocally` takes as a kill may never run (anything between may
      // throw), and the handler/finalizer then reads the old value.
      const local = exceptionLiveRegisters(fnBody, list).has(store.reg) ? "unknown" : isDeadLocally(list, k + 1, store.reg, isFnBody, exitIsDead && ownLists.has(list));
      const dead = local === "dead" || (local === "unknown" && identUses(fnBody, store.reg).reads === 0);
      if (!dead) continue;
      deadStores.add(s);
      deadRegisters.set(s, store.reg);
    }
  }
  return { deadStores, deadRegisters };
}

/** Delete every statement `analyze` named, leaving everything else (order,
 *  identity, every other field) untouched. */
export function applyAnalysis(fnBody: readonly Stmt[], a: DeadStoreAnalysis): readonly Stmt[] {
  let current = fnBody;
  for (const list of stmtLists(fnBody, { sameFrame: true })) {
    const keep = list.filter((s) => !a.deadStores.has(s));
    if (keep.length !== list.length) current = spliceList(current, list, keep);
  }
  return current;
}
