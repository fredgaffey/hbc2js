// destructure array matcher entry: matchArray and its finishers (moved verbatim
// from match.ts, slice M3 of the ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { defUse, identUses, isRegisterName, liveOnEntry } from "../ast.ts";
import type { ArrayElement, ArrayPatternSite, StageCopy } from "./sites.ts";
import { asIdentAssign, isResetStmt } from "./shapes.ts";
import { headStage, isUndefinedSentinel, liveSentinels, onlyWritesOne, resolvePending, stageCopies, withUReads } from "./array-stages.ts";
import type { ElementResult } from "./array-elements.ts";
import { parseCloseBlock, parseDefaultedElementBlock, parseDefaultedPrologueBlock, parseElementBlock, parseHoleBlock, parseHolePrologueBlock, parsePrologueBlock, threadingIntact } from "./array-elements.ts";
import { isBeginStmt, isBindingTarget, nextFnAliases, peelableLead, unfusedFirstStep } from "./array-flow.ts";
import type { RestResult } from "./array-rest.ts";
import { hasPcStore, noPcOrTry, parseRestBlock, pcStoresInert, stripPcStores } from "./array-rest.ts";
import type { TriedResult } from "./array-try.ts";
import { parseTriedUnit } from "./array-try.ts";

// ---------------------------------------------------------------------------
// A — array pattern.
// ---------------------------------------------------------------------------

export function matchArray(rawList: readonly Stmt[], startIndex: number, fnBody: readonly Stmt[], cont: readonly Stmt[]): ArrayPatternSite | null {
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
