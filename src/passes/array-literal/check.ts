// array-literal checker — docs/specs/passes/31-array-literal.md §6.
//
// Recompute-and-diff (the `object-literal`/`optional-chain` pattern):
// nothing here trusts the driver's captured match data. The site is
// re-derived from `before` alone by re-running the real matcher, and the
// written literal is compared element by element against that
// re-derivation.
import type { Expr, Stmt } from "../ast.ts";
import { firstReadOrder, identUses, isPure, isRegisterName, mapExpr, regThrowLive, registerUses } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { inlineEmptyOf, match } from "./match.ts";

function sameExpr(a: Expr, b: Expr): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Independent restatement of §4a's liveness rule: from `list[from]` on, the
 * first statement touching `rX` is a non-reading overwrite, or a
 * `return` (or, handler-free, a `throw`) not touching it comes first; with
 * an exception region in the function only `list[from]` itself may decide.
 */
function unreadAfter(list: readonly Stmt[], from: number, rX: string, ctx: PassContext): boolean {
  const regions = (ctx.cfg as { readonly regions?: readonly unknown[] } | undefined)?.regions;
  const handlerFree = regions !== undefined && regions.length === 0;
  let n = from;
  while (n < list.length) {
    const s = list[n]!;
    const touched = identUses([s], rX);
    const touches = touched.reads > 0 || touched.writes > 0;
    if (s.k === "return") return !touches;
    if (s.k === "throw") return !touches && handlerFree;
    if (touches) {
      if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident" || s.expr.target.name !== rX) return false;
      const v = identUses([{ k: "expr", expr: s.expr.value }], rX);
      return v.reads === 0 && v.writes === 0;
    }
    if (!handlerFree) return false;
    if (s.k !== "expr" && s.k !== "init") return false;
    n++;
  }
  return false;
}

/** Independent restatement: `e` has no effect and reads nothing but
 *  registers and literals (operators `isPure` accepts, over those). */
function inert(e: Expr): boolean {
  if (e.k === "lit") return true;
  if (e.k === "ident") return isRegisterName(e.name);
  if (!isPure(e)) return false;
  if (e.k === "unary") return inert(e.arg);
  if (e.k === "bin" || e.k === "logical") return inert(e.left) && inert(e.right);
  if (e.k === "cond") return inert(e.test) && inert(e.then) && inert(e.else);
  return false;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  const rescan = match(before, ctx);
  if (rescan === null) return { ok: false, reason: "no array-literal site recomputed from before" };
  const site = rescan.data;

  if (site.reg === null) {
    if (after.length !== before.length) return { ok: false, reason: "array-literal (inline k=0) changed the statement count" };
    for (let i = 0; i < before.length; i++) {
      if (i === site.defIndex) continue;
      if (before[i] !== after[i]) return { ok: false, reason: "array-literal (inline k=0) changed a statement other than the one it rewrote" };
    }
    const want = inlineEmptyOf(before[site.defIndex]!);
    if (JSON.stringify(after[site.defIndex]) !== JSON.stringify(want)) {
      return { ok: false, reason: "array-literal (inline k=0) rewrote the statement to something other than the recomputed substitution" };
    }
    return { ok: true };
  }

  // §6 item 7 (§4a): the absorbed statements, re-derived from `before`
  // alone, form maximal contiguous blocks `rX1 = E1; …; rXp = Ep;` each
  // directly followed by the array's own store `rN[m] = V`; replaying the
  // block right to left into `V` (each `rXi` read exactly once, nothing
  // observable evaluated before that read, no register interference, dead
  // after the store) must give element `m` exactly.
  const absorbedSet = new Set(site.absorbed);
  const handlerFree = Array.isArray((ctx.cfg as { readonly regions?: readonly unknown[] } | undefined)?.regions) && (ctx.cfg as unknown as { readonly regions: readonly unknown[] }).regions.length === 0;
  for (const a of site.absorbed) {
    if (absorbedSet.has(a - 1)) continue;
    let storeAt = a;
    while (absorbedSet.has(storeAt)) storeAt++;
    const st = before[storeAt];
    if (st?.k !== "expr" || st.expr.k !== "assign" || st.expr.target.k !== "member" || !st.expr.target.computed || st.expr.target.obj.k !== "ident" || st.expr.target.obj.name !== site.reg || st.expr.target.prop.k !== "lit") {
      return { ok: false, reason: "array-literal absorbed definition is not directly consumed by the array's own store" };
    }
    const m = Number(st.expr.target.prop.text);
    const temps: string[] = [];
    let v: Expr = st.expr.value;
    for (let p = storeAt - 1; p >= a; p--) {
      const d = before[p];
      if (d?.k !== "expr" || d.expr.k !== "assign" || d.expr.target.k !== "ident" || !isRegisterName(d.expr.target.name)) return { ok: false, reason: "array-literal absorbed statement is not a register definition" };
      const rX = d.expr.target.name;
      const e = d.expr.value;
      const eS: readonly Stmt[] = [{ k: "expr", expr: e }];
      const vS: readonly Stmt[] = [{ k: "expr", expr: v }];
      const inV = identUses(vS, rX);
      if (inV.reads !== 1 || inV.writes !== 0) return { ok: false, reason: "array-literal absorbed temporary is not read exactly once by its element" };
      if (!inert(e)) {
        const before1: string[] = [];
        if (firstReadOrder(v, rX, before1) !== "found") return { ok: false, reason: "array-literal absorbed definition would move past an observable evaluation" };
        const ePure = isPure(e);
        if (before1.some((n) => (!ePure && !isRegisterName(n)) || identUses(eS, n).writes > 0)) return { ok: false, reason: "array-literal absorbed definition interferes with a binding read before it" };
      }
      for (const r of registerUses(eS).keys()) if (identUses(vS, r).writes > 0) return { ok: false, reason: "array-literal element rewrites a register an absorbed definition reads" };
      v = mapExpr(v, (x) => (x.k === "ident" && x.name === rX ? e : x));
      temps.push(rX);
      if (!unreadAfter(before, storeAt + 1, rX, ctx)) return { ok: false, reason: "array-literal absorbed a temporary that is not dead after its store" };
    }
    const bareSingle = temps.length === 1 && st.expr.value.k === "ident" && st.expr.value.name === temps[0];
    if (!handlerFree && !bareSingle) {
      if (ctx.fnBody === undefined) return { ok: false, reason: "array-literal absorbed a chain under an exception region without the function body" };
      // Exception edge only; the normal path is unreadAfter per temp above.
      const fnBody = ctx.fnBody;
      if (temps.some((t) => regThrowLive(fnBody, before, t))) return { ok: false, reason: "array-literal absorbed a temporary an exception handler reads" };
    }
    if (site.elements[m] === undefined || !sameExpr(site.elements[m]!, v)) return { ok: false, reason: "array-literal absorbed value is not the element at its store's index" };
  }
  if (after.length !== before.length - site.count - site.absorbed.length) return { ok: false, reason: "array-literal did not remove exactly the folded stores" };
  for (let i = 0; i < site.defIndex; i++) {
    if (before[i] !== after[i]) return { ok: false, reason: "array-literal changed a statement before the definition" };
  }
  // `hoisted` statements are relocated, not deleted, so they must survive
  // verbatim, in order, right before the rebuilt literal (same pattern as
  // `object-literal`'s own checker).
  for (let k = 0; k < site.hoisted.length; k++) {
    if (after[site.defIndex + k] !== site.hoisted[k]) return { ok: false, reason: "array-literal did not hoist the interleaved statement verbatim, in order" };
  }
  const replIndex = site.defIndex + site.hoisted.length;
  const span = site.count + site.hoisted.length + site.absorbed.length;
  for (let i = replIndex + 1, origI = site.defIndex + 1 + span; i < after.length; i++, origI++) {
    if (after[i] !== before[origI]) return { ok: false, reason: "array-literal changed a statement after the folded run" };
  }

  const repl = after[replIndex];
  if (repl === undefined || repl.k !== "expr" || repl.expr.k !== "assign" || repl.expr.target.k !== "ident" || repl.expr.target.name !== site.reg) {
    return { ok: false, reason: "array-literal replacement is not `rN = <array>`" };
  }
  const value = repl.expr.value;
  if (value.k !== "array") return { ok: false, reason: "array-literal replacement value is not an array literal" };
  if (value.elements.length !== site.elements.length) return { ok: false, reason: "array-literal element count differs from the recomputed site" };
  for (let i = 0; i < value.elements.length; i++) {
    if (!sameExpr(value.elements[i]!, site.elements[i]!)) return { ok: false, reason: "array-literal element value is not the store's own value expression, in order" };
  }
  // Belt and braces on §4 precondition 4, restated on the *written* tree: no
  // element may read or write the register the array literal is assigned to.
  const written = value.elements.map((e): Stmt => ({ k: "expr", expr: e }));
  const u = identUses(written, site.reg);
  if (u.reads + u.writes > 0) return { ok: false, reason: "array-literal element value reads the array being built" };
  void ctx;
  return { ok: true };
}
