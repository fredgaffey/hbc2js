// label-clean-late matcher — docs/specs/passes/06-label-clean.md §9.
//
// Stage A's label-clean runs before every stage-B rung, but several stage-B
// rungs (optional-chain, destructure, switch-chain, the try-tail moves, …)
// delete the very `break L` statements that kept a labelled block alive. This
// is the same L1/L2 hygiene re-applied to the JS AST, last of D23's
// structure-recovery block:
//
//   L1 — a `labeled` statement nothing in its body breaks or continues to:
//        splice its body into the enclosing list.
//   L2 — every use is a `break L` in tail position (spec §4's tail set: the
//        last statement of the body, through `if` arms only): delete those
//        breaks, then splice.
//
// A body that declares a block-scoped binding at its top level (`let`/
// `const`, a class or function declaration) is refused: unwrapping would
// widen that binding's scope into the enclosing list.
import type { Stmt } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";

export interface LateSite {
  readonly index: number;
  readonly rule: "L1" | "L2";
}

/** Direct child statement lists of one statement, never a nested function's. */
export function childLists(s: Stmt): readonly (readonly Stmt[])[] {
  switch (s.k) {
    case "if":
      return [s.then, s.else];
    case "while":
    case "do-while":
    case "for":
    case "for-in":
    case "for-of":
    case "labeled":
    case "iife":
      return [s.body];
    case "try":
      return [s.block, s.handler, s.finalizer ?? []];
    case "switch":
      return s.cases.map((c) => c.body);
    default:
      return [];
  }
}

/** `break L` / `continue L` statements anywhere in `list` (labels never cross a function). */
export function labelUses(list: readonly Stmt[], label: string): { breaks: number; continues: number } {
  let breaks = 0;
  let continues = 0;
  const visit = (l: readonly Stmt[]): void => {
    for (const s of l) {
      if (s.k === "break" && s.label === label) breaks++;
      else if (s.k === "continue" && s.label === label) continues++;
      for (const c of childLists(s)) visit(c);
    }
  };
  visit(list);
  return { breaks, continues };
}

/** `list` with every tail-position `break label` removed, plus how many were. */
export function dropTailBreaks(list: readonly Stmt[], label: string): { list: readonly Stmt[]; dropped: number } {
  const last = list[list.length - 1];
  if (last === undefined) return { list, dropped: 0 };
  if (last.k === "break" && last.label === label) return { list: list.slice(0, -1), dropped: 1 };
  if (last.k === "if") {
    const t = dropTailBreaks(last.then, label);
    const e = dropTailBreaks(last.else, label);
    if (t.dropped + e.dropped === 0) return { list, dropped: 0 };
    return { list: [...list.slice(0, -1), { ...last, then: t.list, else: e.list }], dropped: t.dropped + e.dropped };
  }
  return { list, dropped: 0 };
}

export function scopesBinding(s: Stmt): boolean {
  return ((s.k === "decl" || s.k === "init") && s.kind !== "var") || s.k === "classdecl" || s.k === "func";
}

/** The rule that applies to `s`, or null; `refuse` names a declined site. */
export function classify(s: Stmt, refuse?: (reason: string) => void): "L1" | "L2" | null {
  if (s.k !== "labeled") return null;
  const u = labelUses(s.body, s.label);
  if (u.continues > 0) return null;
  let rule: "L1" | "L2";
  if (u.breaks === 0) rule = "L1";
  else if (dropTailBreaks(s.body, s.label).dropped === u.breaks) rule = "L2";
  else return null; // break-not-in-tail: the label is still needed
  if (s.body.some(scopesBinding)) {
    refuse?.("scoped-declaration");
    return null;
  }
  return rule;
}

export function match(list: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], LateSite> | null {
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    const rule = classify(s, (reason) => ctx.refuse?.(s, reason));
    if (rule !== null) return { root: list, nodes: [list], data: { index: i, rule }, at: { functionIndex: ctx.functionIndex, offset: 0 } };
  }
  return null;
}
