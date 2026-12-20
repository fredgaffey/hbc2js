// destructure array matcher: the rest unit and its pc-tracked region (moved
// verbatim from match.ts, slice M3 of the ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { isRegisterName } from "../ast.ts";
import { asCopy, asIdentAssign, asTailBreakGuard, isIdent, isResetStmt } from "./shapes.ts";
import { growEquivSet, parseTail } from "./array-tail.ts";
import { asPcStore, isLitText, NO_STORE, pcGuardRange } from "./array-stages.ts";
import { flagCopy } from "./array-flow.ts";

/** The NewArray lowering: `new Array(0)` before `array-literal` runs, `[]` after. */
function isFreshEmptyArray(e: Expr): boolean {
  if (e.k === "array") return e.elements.length === 0;
  return e.k === "new" && isIdent(e.callee) && e.callee.name === "Array" && e.args.length === 1 && isLitText(e.args[0]!, "0");
}

export interface RestResult {
  readonly target: string;
  readonly resolvedPrevTarget: string | null;
  readonly u: Expr;
  /** The loop's scratch registers (index, index copy, value, done flags). */
  readonly scratch: readonly string[];
  /** The step register when it is not written `= 1` inside the rest block
   *  itself (v84/v94 hoist it); the caller proves it from the run. */
  readonly oneOutside: string | null;
}

export function parseRestBlock(body: readonly Stmt[], label: string, rIter: string, rNextFn: string, prevDone: ReadonlySet<string>, prevStage: string): RestResult | null {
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
export function pcStoresInert(list: readonly Stmt[], startIndex: number, fnBody: readonly Stmt[]): boolean {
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
export function stripPcStores(body: readonly Stmt[]): readonly Stmt[] {
  const out: Stmt[] = [];
  for (const s of body) {
    if (asPcStore(s) !== null) continue;
    if (s.k === "labeled") out.push({ ...s, body: stripPcStores(s.body) });
    else if (s.k === "if") out.push({ ...s, then: stripPcStores(s.then), else: stripPcStores(s.else) });
    else out.push(s);
  }
  return out;
}

export function hasPcStore(body: readonly Stmt[]): boolean {
  return body.some((s) => asPcStore(s) !== null || (s.k === "labeled" && hasPcStore(s.body)) || (s.k === "if" && (hasPcStore(s.then) || hasPcStore(s.else))));
}

export function noPcOrTry(body: readonly Stmt[]): boolean {
  for (const s of body) {
    if (s.k === "try") return false;
    if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && (s.expr.target.name === "__pc" || s.expr.target.name === "__exc")) return false;
    if (s.k === "labeled" && !noPcOrTry(s.body)) return false;
    if (s.k === "if" && (!noPcOrTry(s.then) || !noPcOrTry(s.else))) return false;
  }
  return true;
}
