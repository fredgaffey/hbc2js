// Statement shape: the one place that knows where each `Stmt` kind keeps its
// child statement lists and its head expressions (architecture review
// 2026-12-13, candidate 1; designs burn-1213/design/stmtshape-{A,B,C}.md).
//
// Everything here derives from `SHAPE`, a per-kind table checked with
// `satisfies` over `Stmt["k"]`: adding a statement kind is a typecheck error
// in this file, never a silent `default: return []` in a rung's private copy.
//
// Frame rule (matches the framework's `stmtLists` / `mapStmts` /
// `spliceList`, which every rung's site enumeration already uses):
//   - a `func` statement has no parts here: its body is a different pass site
//     (walkers that cross into nested functions, like `walk`, do so
//     explicitly);
//   - an `iife` body IS a child list (slot `newFunction: true`), so a caller
//     that must not cross into it filters on that flag or on `s.k`.
//   - a `try` without a `finalizer` has no finalizer slot (never `[]`), and
//     rebuilding never adds one.
//
// Order: heads before the lists they guard, cases in order with each case's
// test right before its body (`do-while` included: the existing walkers visit
// its test first, and byte identity of their callers depends on it).
//
// Lives in emit/ because emit code (loop-env-scope) needs it and emit must not
// import from passes; `src/passes/ast.ts` re-exports it for the rungs (D12a).
import type { Expr, Stmt } from "./ast.ts";

export type SlotField = "then" | "else" | "body" | "block" | "handler" | "finalizer" | "case";

/** One child statement list of a statement, with what a jump inside it means. */
export interface Slot {
  readonly list: readonly Stmt[];
  readonly field: SlotField;
  /** Case index for `"case"`, else 0. */
  readonly index: number;
  /** For a `"case"` slot, the case's test (null for `default:`); else null. */
  readonly caseTest: Expr | null;
  /** A bare `break` inside this list exits the owning statement (loops, switch). */
  readonly breaks: boolean;
  /** A bare `continue` inside this list targets the owning statement (loops). */
  readonly continues: boolean;
  /** The owning statement's own label (labelled loops, `labeled`), else null. */
  readonly label: string | null;
  /** True only for `iife`: a new function, so jumps and labels do not cross it. */
  readonly newFunction: boolean;
}

/** A head expression or a child list, in walk order. */
export type Part = { readonly k: "expr"; readonly expr: Expr } | { readonly k: "list"; readonly slot: Slot };

/** The `Stmt` member(s) whose `k` admits `K` (`for-in`/`for-of` share one member). */
type Of<K extends Stmt["k"]> = Stmt extends infer T ? (T extends { readonly k: infer KK } ? (K extends KK ? T : never) : never) : never;
interface Shape<S extends Stmt> {
  readonly parts: (s: S) => readonly Part[];
  /** Rebuild from new heads and lists, both in `parts` order. Called only on change. */
  readonly rebuild: (s: S, heads: readonly Expr[], lists: readonly (readonly Stmt[])[]) => S;
}
type ShapeTable = { readonly [K in Stmt["k"]]: Shape<Of<K>> };

const NONE: readonly Part[] = Object.freeze([]);
const e = (expr: Expr): Part => ({ k: "expr", expr });
const slot = (list: readonly Stmt[], field: SlotField, o: Partial<Omit<Slot, "list" | "field">> = {}): Part => ({
  k: "list",
  slot: { list, field, index: o.index ?? 0, caseTest: o.caseTest ?? null, breaks: o.breaks ?? false, continues: o.continues ?? false, label: o.label ?? null, newFunction: o.newFunction ?? false },
});
const leaf = { parts: () => NONE, rebuild: <S>(s: S): S => s } as const;
const loopBody = (s: { readonly body: readonly Stmt[]; readonly label: string | null }): Part => slot(s.body, "body", { breaks: true, continues: true, label: s.label });

const SHAPE = {
  expr: { parts: (s) => [e(s.expr)], rebuild: (s, h) => ({ ...s, expr: h[0]! }) },
  decl: leaf,
  init: { parts: (s) => [e(s.value)], rebuild: (s, h) => ({ ...s, value: h[0]! }) },
  if: { parts: (s) => [e(s.test), slot(s.then, "then"), slot(s.else, "else")], rebuild: (s, h, l) => ({ ...s, test: h[0]!, then: l[0]!, else: l[1]! }) },
  while: {
    parts: (s) => (s.test !== undefined ? [e(s.test), loopBody(s)] : [loopBody(s)]),
    rebuild: (s, h, l) => ({ ...s, ...(s.test !== undefined ? { test: h[0]! } : {}), body: l[0]! }),
  },
  "do-while": { parts: (s) => [e(s.test), loopBody(s)], rebuild: (s, h, l) => ({ ...s, test: h[0]!, body: l[0]! }) },
  for: {
    parts: (s) => [...(s.init !== null ? [e(s.init)] : []), e(s.test), ...(s.update !== null ? [e(s.update)] : []), loopBody(s)],
    rebuild: (s, h, l) => {
      let i = 0;
      const init = s.init === null ? null : h[i++]!;
      const test = h[i++]!;
      const update = s.update === null ? null : h[i++]!;
      return { ...s, init, test, update, body: l[0]! };
    },
  },
  "for-in": { parts: (s) => [e(s.left), e(s.right), loopBody(s)], rebuild: (s, h, l) => ({ ...s, left: h[0]!, right: h[1]!, body: l[0]! }) },
  "for-of": { parts: (s) => [e(s.left), e(s.right), loopBody(s)], rebuild: (s, h, l) => ({ ...s, left: h[0]!, right: h[1]!, body: l[0]! }) },
  labeled: { parts: (s) => [slot(s.body, "body", { label: s.label })], rebuild: (s, _h, l) => ({ ...s, body: l[0]! }) },
  break: leaf,
  continue: leaf,
  return: { parts: (s) => (s.arg !== null ? [e(s.arg)] : NONE), rebuild: (s, h) => ({ ...s, arg: h[0]! }) },
  throw: { parts: (s) => [e(s.arg)], rebuild: (s, h) => ({ ...s, arg: h[0]! }) },
  try: {
    parts: (s) => [slot(s.block, "block"), slot(s.handler, "handler"), ...(s.finalizer !== undefined ? [slot(s.finalizer, "finalizer")] : [])],
    rebuild: (s, _h, l) => ({ ...s, block: l[0]!, handler: l[1]!, ...(s.finalizer !== undefined ? { finalizer: l[2]! } : {}) }),
  },
  switch: {
    parts: (s) => {
      const out: Part[] = [e(s.disc)];
      s.cases.forEach((c, index) => {
        if (c.test !== null) out.push(e(c.test));
        out.push(slot(c.body, "case", { index, caseTest: c.test, breaks: true }));
      });
      return out;
    },
    rebuild: (s, h, l) => {
      let i = 1;
      const cases = s.cases.map((c, j) => {
        const test = c.test === null ? null : h[i++]!;
        const body = l[j]!;
        return test === c.test && body === c.body ? c : { ...c, test, body };
      });
      return { ...s, disc: h[0]!, cases };
    },
  },
  func: leaf, // a different pass site: see the frame rule above
  classdecl: { parts: (s) => [e(s.value)], rebuild: (s, h) => ({ ...s, value: h[0]! }) },
  directive: leaf,
  iife: { parts: (s) => [slot(s.body, "body", { newFunction: true })], rebuild: (s, _h, l) => ({ ...s, body: l[0]! }) },
  comment: leaf,
  raw: leaf,
} satisfies ShapeTable;

const shapeOf = (s: Stmt): Shape<Stmt> => (SHAPE as unknown as Record<Stmt["k"], Shape<Stmt>>)[s.k];

/** Head expressions and child lists of `s`, in walk order (see header). */
export function stmtParts(s: Stmt): readonly Part[] {
  return shapeOf(s).parts(s);
}

// ---- Tier 1: the read-only same-frame walk. No options. ----

/** The statement lists directly inside `s` (frame rule above). */
export function childLists(s: Stmt): readonly (readonly Stmt[])[] {
  const out: (readonly Stmt[])[] = [];
  for (const p of stmtParts(s)) if (p.k === "list") out.push(p.slot.list);
  return out;
}

/** Every statement in `list` and its nested child lists, pre-order, lazily. */
export function* frameStmts(list: readonly Stmt[]): Generator<Stmt, void, undefined> {
  for (const s of list) {
    yield s;
    for (const l of childLists(s)) yield* frameStmts(l);
  }
}

// ---- Tier 2: slots with their jump meaning, and identity-preserving rebuild. ----

/** Same lists, same order as `childLists(s)`, with metadata. */
export function childSlots(s: Stmt): readonly Slot[] {
  const out: Slot[] = [];
  for (const p of stmtParts(s)) if (p.k === "list") out.push(p.slot);
  return out;
}

/** Rebuild `s` with each head through `fe` and each child list through `fl`,
 *  in walk order (heads interleaved with lists exactly as `stmtParts`).
 *  Returns `s` itself when nothing changed. */
export function mapParts(s: Stmt, fe: (e: Expr) => Expr, fl: (list: readonly Stmt[], slot: Slot) => readonly Stmt[]): Stmt {
  const shape = shapeOf(s);
  const parts = shape.parts(s);
  if (parts.length === 0) return s;
  const heads: Expr[] = [];
  const lists: (readonly Stmt[])[] = [];
  let changed = false;
  for (const p of parts) {
    if (p.k === "expr") {
      const x = fe(p.expr);
      if (x !== p.expr) changed = true;
      heads.push(x);
    } else {
      const x = fl(p.slot.list, p.slot);
      if (x !== p.slot.list) changed = true;
      lists.push(x);
    }
  }
  return changed ? shape.rebuild(s, heads, lists) : s;
}

const same = <T>(x: T): T => x;
/** Rebuild `s` with each child list replaced by `f(list, slot)`; `s` itself when unchanged. */
export function mapChildLists(s: Stmt, f: (list: readonly Stmt[], slot: Slot) => readonly Stmt[]): Stmt {
  return mapParts(s, same, f);
}

// ---- Tier 3: queries with at least two callers. ----

/** `break label` / `continue label` in `list` and its nested child lists,
 *  stopping at a new function (`iife` body, `func`): labels never cross one. */
export function labelUses(list: readonly Stmt[], label: string): { readonly breaks: number; readonly continues: number } {
  let breaks = 0;
  let continues = 0;
  const visit = (l: readonly Stmt[]): void => {
    for (const s of l) {
      if (s.k === "break" && s.label === label) breaks++;
      else if (s.k === "continue" && s.label === label) continues++;
      for (const sl of childSlots(s)) if (!sl.newFunction) visit(sl.list);
    }
  };
  visit(list);
  return { breaks, continues };
}

/** Bare `break`s in `list` not captured by a nested loop or `switch`; a new
 *  function (`iife` body) captures them too. */
export function escapingBareBreaks(list: readonly Stmt[]): number {
  let n = 0;
  for (const s of list) {
    if (s.k === "break" && s.label === null) n++;
    for (const sl of childSlots(s)) if (!sl.breaks && !sl.newFunction) n += escapingBareBreaks(sl.list);
  }
  return n;
}
