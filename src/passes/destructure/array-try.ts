// destructure array matcher: try-wrapped (abrupt-close) units (moved verbatim
// from match.ts, slice M3 of the ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { defUse, isRegisterName } from "../ast.ts";
import { asCallAssign, asCopy, asIdentAssign, asTailBreakGuard, asTupleRead, collapseDefault, isIdent, isResetStmt, isUndefLit } from "./shapes.ts";
import type { TailResult } from "./array-tail.ts";
import { exprEq, growEquivSet, parseTail } from "./array-tail.ts";
import { asPcStore, isLitText, NO_STORE, pcGuardRange } from "./array-stages.ts";
import type { Flow } from "./array-flow.ts";
import { flagCopy, joinFlows, tagsOf, walkFlow } from "./array-flow.ts";
import { hasPcStore, stripPcStores } from "./array-rest.ts";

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

export interface TriedResult {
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
export function parseTriedUnit(lo: Extract<Stmt, { k: "labeled" }>, prev: { readonly rIter: string; readonly rNextFn: string; readonly prevDone: ReadonlySet<string>; readonly prevStage: string } | null, priorWrites: ReadonlySet<string>): TriedResult | null {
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
