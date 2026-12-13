// Statement shape: the one place that knows where each `Stmt` kind keeps its
// child statement lists and its head expressions (architecture review
// 2026-12-13, candidate 1; designs burn-1213/design/stmtshape-{A,B,C}.md).
//
// Everything here derives from `SHAPE`, a per-kind table checked with
// `satisfies` over `Stmt["k"]`: adding a statement kind is a typecheck error
// in this file, never a silent `default: return []` in a rung's private copy.
//
// Frame rule (matches the framework's `stmtLists` / `spliceList`, and
// `walk` / `mapStmts`, whose hand-written switches the conformance test locks
// to this table):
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

/** The `Stmt` member(s) whose `k` admits `K` (`for-in`/`for-of` share one member). */
type Of<K extends Stmt["k"]> = Stmt extends infer T ? (T extends { readonly k: infer KK } ? (K extends KK ? T : never) : never) : never;
/** The per-kind (instance-independent) half of a `Slot`. */
interface SlotMeta {
  readonly field: SlotField;
  readonly breaks: boolean;
  readonly continues: boolean;
  readonly newFunction: boolean;
}
type OnExpr = (e: Expr) => void;
type OnList = (list: readonly Stmt[], meta: SlotMeta, index: number) => void;
interface Shape<S extends Stmt> {
  /** Visit heads and child lists in walk order. Allocates nothing itself, so
   *  `walk` (the hottest framework path) pays no per-statement garbage. */
  readonly each: (s: S, fe: OnExpr, fl: OnList) => void;
  /** Rebuild from new heads and lists, both in `each` order. Called only on change. */
  readonly rebuild: (s: S, heads: readonly Expr[], lists: readonly (readonly Stmt[])[]) => S;
}
type ShapeTable = { readonly [K in Stmt["k"]]: Shape<Of<K>> };

const meta = (field: SlotField, breaks = false, continues = false, newFunction = false): SlotMeta => Object.freeze({ field, breaks, continues, newFunction });
const THEN = meta("then");
const ELSE = meta("else");
const LOOP = meta("body", true, true);
const LABELED = meta("body");
const BLOCK = meta("block");
const HANDLER = meta("handler");
const FINALLY = meta("finalizer");
const CASE = meta("case", true);
const IIFE = meta("body", false, false, true);
const leaf = { each: () => {}, rebuild: <S>(s: S): S => s } as const;

const SHAPE = {
  expr: { each: (s, fe) => fe(s.expr), rebuild: (s, h) => ({ ...s, expr: h[0]! }) },
  decl: leaf,
  init: { each: (s, fe) => fe(s.value), rebuild: (s, h) => ({ ...s, value: h[0]! }) },
  if: {
    each: (s, fe, fl) => (fe(s.test), fl(s.then, THEN, 0), fl(s.else, ELSE, 0)),
    rebuild: (s, h, l) => ({ ...s, test: h[0]!, then: l[0]!, else: l[1]! }),
  },
  while: {
    each: (s, fe, fl) => {
      if (s.test !== undefined) fe(s.test);
      fl(s.body, LOOP, 0);
    },
    rebuild: (s, h, l) => ({ ...s, ...(s.test !== undefined ? { test: h[0]! } : {}), body: l[0]! }),
  },
  "do-while": { each: (s, fe, fl) => (fe(s.test), fl(s.body, LOOP, 0)), rebuild: (s, h, l) => ({ ...s, test: h[0]!, body: l[0]! }) },
  for: {
    each: (s, fe, fl) => {
      if (s.init !== null) fe(s.init);
      fe(s.test);
      if (s.update !== null) fe(s.update);
      fl(s.body, LOOP, 0);
    },
    rebuild: (s, h, l) => {
      let i = 0;
      const init = s.init === null ? null : h[i++]!;
      const test = h[i++]!;
      const update = s.update === null ? null : h[i++]!;
      return { ...s, init, test, update, body: l[0]! };
    },
  },
  "for-in": { each: (s, fe, fl) => (fe(s.left), fe(s.right), fl(s.body, LOOP, 0)), rebuild: (s, h, l) => ({ ...s, left: h[0]!, right: h[1]!, body: l[0]! }) },
  "for-of": { each: (s, fe, fl) => (fe(s.left), fe(s.right), fl(s.body, LOOP, 0)), rebuild: (s, h, l) => ({ ...s, left: h[0]!, right: h[1]!, body: l[0]! }) },
  labeled: { each: (s, _fe, fl) => fl(s.body, LABELED, 0), rebuild: (s, _h, l) => ({ ...s, body: l[0]! }) },
  break: leaf,
  continue: leaf,
  return: {
    each: (s, fe) => {
      if (s.arg !== null) fe(s.arg);
    },
    rebuild: (s, h) => ({ ...s, arg: h[0]! }),
  },
  throw: { each: (s, fe) => fe(s.arg), rebuild: (s, h) => ({ ...s, arg: h[0]! }) },
  try: {
    each: (s, _fe, fl) => {
      fl(s.block, BLOCK, 0);
      fl(s.handler, HANDLER, 0);
      if (s.finalizer !== undefined) fl(s.finalizer, FINALLY, 0);
    },
    rebuild: (s, _h, l) => ({ ...s, block: l[0]!, handler: l[1]!, ...(s.finalizer !== undefined ? { finalizer: l[2]! } : {}) }),
  },
  switch: {
    each: (s, fe, fl) => {
      fe(s.disc);
      for (let i = 0; i < s.cases.length; i++) {
        const c = s.cases[i]!;
        if (c.test !== null) fe(c.test);
        fl(c.body, CASE, i);
      }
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
  classdecl: { each: (s, fe) => fe(s.value), rebuild: (s, h) => ({ ...s, value: h[0]! }) },
  directive: leaf,
  iife: { each: (s, _fe, fl) => fl(s.body, IIFE, 0), rebuild: (s, _h, l) => ({ ...s, body: l[0]! }) },
  comment: leaf,
  raw: leaf,
} satisfies ShapeTable;

const shapeOf = (s: Stmt): Shape<Stmt> => (SHAPE as unknown as Record<Stmt["k"], Shape<Stmt>>)[s.k];

/** Visit `s`'s heads (`fe`) and child lists (`fl`) in walk order without
 *  allocating. Framework-internal: no `src/` caller
 *  (`walk` keeps its own switch, locked to this by the conformance test); the
 *  specification the tests read. */
export function eachPart(s: Stmt, fe: (e: Expr) => void, fl: (list: readonly Stmt[]) => void): void {
  shapeOf(s).each(s, fe, fl);
}

/** The full `Slot` for a list `each` reported (label and case test are per instance). */
function toSlot(s: Stmt, list: readonly Stmt[], m: SlotMeta, index: number): Slot {
  const label = s.k === "labeled" || m === LOOP ? (s as { readonly label: string | null }).label : null;
  const caseTest = s.k === "switch" ? s.cases[index]!.test : null;
  return { list, field: m.field, index, caseTest, breaks: m.breaks, continues: m.continues, label, newFunction: m.newFunction };
}

// ---- Tier 1: the read-only same-frame child lists. No options. ----

/** The statement lists directly inside `s` (frame rule above). */
export function childLists(s: Stmt): readonly (readonly Stmt[])[] {
  const out: (readonly Stmt[])[] = [];
  shapeOf(s).each(s, ignore, (list) => out.push(list));
  return out;
}
const ignore = (): void => {};

// ---- Tier 2: slots with their jump meaning, and identity-preserving rebuild. ----

/** Same lists, same order as `childLists(s)`, with metadata. */
export function childSlots(s: Stmt): readonly Slot[] {
  const out: Slot[] = [];
  shapeOf(s).each(s, ignore, (list, m, i) => out.push(toSlot(s, list, m, i)));
  return out;
}

/** Rebuild `s` with each head through `fe` and each child list through `fl`,
 *  in walk order (heads interleaved with lists exactly as `eachPart`).
 *  Returns `s` itself when nothing changed. Framework-internal (`mapStmts`).
 *  The `heads`/`lists` arrays only exist once something changed. */
export function mapParts(s: Stmt, fe: (e: Expr) => Expr, fl: (list: readonly Stmt[], slot: Slot) => readonly Stmt[]): Stmt {
  const shape = shapeOf(s);
  if (shape === (leaf as unknown)) return s;
  let heads: Expr[] | null = null;
  let lists: (readonly Stmt[])[] | null = null;
  let nh = 0;
  let nl = 0;
  const wantsSlot = fl.length >= 2; // `mapStmts` passes a one-argument `fl`: build no Slot for it
  const changed = (): void => {
    heads = [];
    lists = [];
    let h = 0;
    let l = 0;
    shape.each(s, (x) => void (h++ < nh && heads!.push(x)), (x) => void (l++ < nl && lists!.push(x)));
  };
  shape.each(
    s,
    (x) => {
      const y = fe(x);
      if (heads === null && y !== x) changed();
      (heads as Expr[] | null)?.push(y);
      nh++;
    },
    (x, m, i) => {
      const y = wantsSlot ? fl(x, toSlot(s, x, m, i)) : fl(x, undefined as unknown as Slot);
      if (heads === null && y !== x) changed();
      (lists as (readonly Stmt[])[] | null)?.push(y);
      nl++;
    },
  );
  return heads === null ? s : shape.rebuild(s, heads, lists!);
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
