// destructure matcher — docs/LOWERING-CATALOGUE.md row 22,
// docs/specs/passes/16-destructure.md §4. Site = one statement list `L`.
// Recognises the array-iterator-protocol idiom (§2.1-2.4) and the
// object-property idiom (§2.5), each as a run of *consecutive sibling*
// statements. Both scans are pure and tolerant of the register-copy
// cosmetics §2.6 documents between v94 and v99, but strict on load-bearing
// shape: any statement that does not fit the grammar stops the scan, and
// (per §4 precondition 1) an array run that started threading iterator
// state must complete or be refused whole — a partial array rewrite would
// leave the leftover elements referring to registers the rewrite deleted.
//
// v1 scope (see docs/BUGS.md): this rung recognises
// *flat* labeled blocks, PLUS one nested shape — a per-element **default**
// (§2.2): a 2-level `Lo`/`Ld` pair fused with the prologue for element 0, or
// a 3-level `Lo`/`Ld`/`Ls` chain for later elements (`parseDefaultedPrologueBlock`
// / `parseDefaultedElementBlock` below). Only the *direct-commit* variant is
// recognised (the defaulted element's own value register is the check/commit
// register with no separate staging register) — the staged-commit-plus-default
// combination §2.2 mentions (e.g. `37`'s `b = 99`) is still refused
// (`broken-threading`, since the staged head shape does not parse as a plain
// reset). Holes-by-shape (§2.3, BUGS.md 2026-09-02) are recognised at
// v84/v94/v96 via `resolvePending`'s three-way dataflow split (a commit
// header found -> real target; no header but the stage register is read
// again before redefinition -> direct-commit target; no header and the
// stage is provably dead (`isDeadFrom`) -> hole) — v98/v99 lower the same
// hole through an unhandled shape and stay refused. Array rest (§2.4)
// remains out of scope at *every* version — measured to be structurally
// unreachable (the append loop's own `try`/`catch` is inherent to the
// lowering, not a top-level-only artifact), see §8 Q1 and
// `docs/lowering/destructuring.md`. A **nested compound pattern as an array
// element** (`[a = 1, [b = 2]] = xs`, `[{x = 3}] = ys`) is likewise out of
// scope at every version, for the same reason as rest: `ArrayElement.target`
// is never a recursive `Pattern` in this file, but measured directly
// (BUGS.md 2026-09-02 follow-up, 2026-09-05, `70-destructure-nested-default`)
// this is structurally unreachable anyway — as soon as an array element is
// itself a compound pattern, Hermes wraps the whole site in the same
// `__pc`-tracked region rest uses (even with zero defaults present, even in
// a parameter-default position), so precondition 6 (`pc-tracked-region`)
// already refuses it before any nested-target code path would run. Object
// patterns support plain reads, defaulted properties (including
// nested-pattern defaults one level via `target` recursion is NOT
// implemented — a nested object/array target is refused,
// `non-register-target`) and the 3-argument rest form.
import type { Pattern, PatternElement, Stmt } from "../ast.ts";
import { continuationAfter } from "../ast.ts";
import type { PassContext } from "../types.ts";
import type { DestructureMatch, DestructureSite } from "./sites.ts";
import { matchObject } from "./object.ts";
import { inlineSharedTail } from "./array-flow.ts";
import { matchArray } from "./array.ts";
export { FUSED_NEXT, inlineSharedTail, peelableLead } from "./array-flow.ts";
export { isCopyStmt } from "./array-stages.ts";
export type { ArrayPatternSite, DestructureMatch, DestructureSite, ObjectPatternSite, ObjectPropSite, ObjectRestSite, RefuseReason, StageCopy } from "./sites.ts";

// ---------------------------------------------------------------------------
// Driver entry point.
// ---------------------------------------------------------------------------

/** Idempotence (PL-08): a `destructure` output statement contains none of
 *  the raw idiom's anchors, so re-scanning it never matches again. */
/** `cont`: what runs after `list` in the frame (default
 *  `continuationAfter(fnBody, list)`); the checker's rescan of a slice of
 *  `list` passes the original list's, so both views agree (#37634). */
export function match(list: readonly Stmt[], ctx: PassContext, cont?: readonly Stmt[]): DestructureMatch | null {
  const fnBody = ctx.fnBody ?? list;
  const tail = cont ?? continuationAfter(fnBody, list);
  for (let i = 0; i < list.length; i++) {
    const arr = matchArray(list, i, fnBody, tail);
    if (arr !== null) return { root: list, nodes: [list], data: arr, at: { functionIndex: ctx.functionIndex, offset: i } };
    const obj = matchObject(list, i, fnBody);
    if (obj !== null) return { root: list, nodes: [list], data: obj, at: { functionIndex: ctx.functionIndex, offset: i } };
  }
  // §8.11: a run whose tries share one close tail, matched on the list with
  // the tail inlined; every inlined handler must be one of the run's.
  for (let p = 0; p < list.length; p++) {
    const sh = inlineSharedTail(list, p);
    if (sh === null) continue;
    for (let i = 0; i <= p; i++) {
      const arr = matchArray(sh.list, i, fnBody, tail);
      if (arr === null || arr.startIndex > p || sh.hits.some((h) => h < arr.startIndex || h >= arr.endIndex)) continue;
      return { root: list, nodes: [list], data: { ...arr, shared: p }, at: { functionIndex: ctx.functionIndex, offset: i } };
    }
  }
  return null;
}

export function buildPattern(site: DestructureSite): Pattern {
  if (site.kind === "array") {
    const elements: PatternElement[] = site.elements.map((e) => (e.hole === true ? { k: "hole" } : e.rest === true ? { k: "prest", target: { k: "pid", name: e.target! } } : { k: "pel", target: { k: "pid", name: e.target! }, ...(e.init !== undefined ? { init: e.init } : {}) }));
    return { k: "parr", elements };
  }
  const propsOut: { readonly key: string; readonly value: PatternElement }[] = site.props.map((p) => ({ key: p.key, value: { k: "pel" as const, target: { k: "pid" as const, name: p.target }, ...(p.init !== undefined ? { init: p.init } : {}) } }));
  if (site.rest !== null) propsOut.push({ key: "", value: { k: "prest", target: { k: "pid", name: site.rest.target } } });
  return { k: "pobj", props: propsOut };
}

export function rewriteList(list: readonly Stmt[], site: DestructureSite): readonly Stmt[] {
  if (site.kind === "array" && site.shared !== undefined) {
    const sh = inlineSharedTail(list, site.shared);
    if (sh === null) throw new Error("destructure: shared close tail vanished between match and rewrite");
    const { shared: _, ...inner } = site;
    return rewriteList(sh.list, inner);
  }
  const pattern = buildPattern(site);
  const stmt: Stmt = { k: "expr", expr: { k: "destructure", pattern, source: site.source } };
  const restores: Stmt[] = (site.kind === "array" ? site.restore : []).map((name) => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name }, value: { k: "lit", text: "undefined" } } }) as Stmt);
  const lead = site.kind === "array" ? (site.lead ?? []) : [];
  const copies: Stmt[] = (site.kind === "array" ? (site.copies ?? []) : []).map((c) => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name: c.reg }, value: { k: "ident", name: c.from } } }) as Stmt);
  return [...list.slice(0, site.startIndex), ...lead, ...restores, stmt, ...copies, ...list.slice(site.endIndex)];
}
