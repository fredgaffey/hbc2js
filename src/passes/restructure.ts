// docs/specs/passes/29-yield-loop.md section 3 -- the framework service spec 25
// section 2 calls **F25-4** `restructureSegments`.
//
// The generator rungs thread a resume-dispatcher's arms back into the segments
// that suspend into them. In the ACYCLIC case (spec 25 section 1.4) every arm
// lands where the label/loop/try nesting it already had still holds, and the
// result is ordinary JavaScript. When the suspend graph has a BACK EDGE the
// threaded arm carries a `break L` out of the `L:`-labelled block that used to
// enclose it -- a statement that no longer parses, and whose meaning is exactly
// "jump to the head of the statements that FOLLOW `L: { ... }`".
//
// That is the whole restructuring problem, stated in the tree: the *segments*
// are the tails of the labelled blocks, and the *edges* are the labelled
// `break`s. A `break L` still inside `L:` is a forward edge and needs nothing;
// a `break L` that has escaped `L:` is a back edge to the head of `L`'s tail,
// and is realised by wrapping that tail in `L: while (true) { ... break; }` and
// spelling the edge `continue L`.
//
// Sound by construction: the only nodes introduced are a `while (true)` around
// a suffix of a statement list and a trailing `break`, and the only nodes
// rewritten are `break`s that had no binder at all. Every other edge keeps the
// program point it already targeted, because the labelled block and its tail
// both stay where they were.
import type { Slot, Stmt } from "./ast.ts";
import { childSlots, mapChildLists } from "./ast.ts";

/** Migration shim (stmt-shape, critique-stmtshape-1213): `for-in`/`for-of`
 *  and `iife` are opaque here, as they were before the stmt-shape migration (review 2026-12-13: a missed opportunity, kept so
 *  `binds` and these lists stay consistent and the output byte-identical). */
const OPAQUE: ReadonlySet<Stmt["k"]> = new Set(["for-in", "for-of", "iife"]);

/** The path segment a child list adds (generator-shape and yield-loop key on these). */
function seg(s: Stmt, sl: Slot): string {
  switch (sl.field) {
    case "then": return "if-then";
    case "else": return "if-else";
    case "block": return "try-block";
    case "handler": return "try-handler";
    case "finalizer": return "try-finalizer";
    case "case": return `case:${sl.index}`;
    case "body": return s.k === "labeled" ? `labeled:${s.label}` : `loop:${sl.label ?? ""}`;
  }
}

/** The child statement lists of `s`, each with the path segment it adds
 *  (named apart from stmt-shape's `childLists`, which has no segments). A
 *  nested `func` is deliberately opaque: it is a different frame. */
export function segLists(s: Stmt): readonly { readonly seg: string; readonly list: readonly Stmt[] }[] {
  return OPAQUE.has(s.k) ? [] : childSlots(s).map((sl) => ({ seg: seg(s, sl), list: sl.list }));
}

/** Rebuild `s` with each child list replaced by `f(list, seg)`; `s` itself when unchanged. */
export function mapSegLists(s: Stmt, f: (list: readonly Stmt[], seg: string) => readonly Stmt[]): Stmt {
  return OPAQUE.has(s.k) ? s : mapChildLists(s, (list, sl) => f(list, seg(s, sl)));
}

/** The label a statement binds for a `break`/`continue`, if any. */
function binds(s: Stmt): string | null {
  if (s.k === "labeled") return s.label;
  if (s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of") return s.label;
  return null;
}

/** liveness-review-1214: the edge scan also enters for-in/for-of bodies,
 *  which `segLists` keeps opaque for the generator threader's path keys. A
 *  `break L` in there is an edge like any other: unseen, it would dangle, or
 *  be silently rebound to the `L: while (true)` a sibling edge introduces.
 *  So it walks the framework's slots directly, stopping only at a new
 *  function (`iife`), which no jump or label crosses. */
function edgeLists(s: Stmt): readonly (readonly Stmt[])[] {
  return childSlots(s).filter((sl) => !sl.newFunction).map((sl) => sl.list);
}

/** Labels that a `break`/`continue` inside `stmts` names but that `stmts` does
 *  not itself bind -- the back edges of this list. `continue` is recorded
 *  separately because it is never restructurable here (see R-YL3). */
function escaping(stmts: readonly Stmt[], bound: readonly string[], out: Map<string, "break" | "continue">): void {
  for (const s of stmts) {
    if ((s.k === "break" || s.k === "continue") && s.label !== null && !bound.includes(s.label)) {
      if (s.k === "continue" || !out.has(s.label)) out.set(s.label, s.k);
      continue;
    }
    const b = binds(s);
    const inner = b === null ? bound : [...bound, b];
    for (const c of edgeLists(s)) escaping(c, inner, out);
  }
}

/** Every escaping `break label` becomes `continue label`. */
function toContinue(stmts: readonly Stmt[], label: string, bound: readonly string[]): readonly Stmt[] {
  return stmts.map((s) => {
    if (s.k === "break" && s.label === label && !bound.includes(label)) return { k: "continue", label } as Stmt;
    const b = binds(s);
    const inner = b === null ? bound : [...bound, b];
    return mapChildLists(s, (list, sl) => (sl.newFunction ? list : toContinue(list, label, inner)));
  });
}

export type Restructure = { readonly ok: true; readonly body: readonly Stmt[]; readonly loops: number } | { readonly ok: false; readonly reason: string };

/**
 * Turn the back edges of `body` -- labelled `break`s that have escaped their
 * own labelled block -- into real loops. Returns the rebuilt body and how many
 * loops it introduced, or the reason it refused.
 */
export function restructureSegments(body: readonly Stmt[]): Restructure {
  let loops = 0;
  let refusal: string | null = null;
  const fix = (list: readonly Stmt[]): readonly Stmt[] => {
    let out: Stmt[] = list.map((s) => mapSegLists(s, (child) => fix(child)));
    for (let i = out.length - 1; i >= 0; i--) {
      const s = out[i]!;
      if (s.k !== "labeled") continue;
      const tail = out.slice(i + 1);
      const esc = new Map<string, "break" | "continue">();
      escaping(tail, [], esc);
      const kind = esc.get(s.label);
      if (kind === undefined) continue;
      if (kind === "continue") {
        refusal ??= `a \`continue ${s.label}\` escaped its own labelled block; only a \`break\` back edge is a loop (R-YL3)`;
        continue;
      }
      loops++;
      const looped: Stmt = { k: "while", label: s.label, test: { k: "lit", text: "true" }, body: [...toContinue(tail, s.label, []), { k: "break", label: null }] };
      out = [...out.slice(0, i + 1), looped];
    }
    return out;
  };
  const fixed = fix(body);
  if (refusal !== null) return { ok: false, reason: refusal };
  const left = new Map<string, "break" | "continue">();
  escaping(fixed, [], left);
  const stuck = [...left.keys()][0];
  if (stuck !== undefined) return { ok: false, reason: `\`break ${stuck}\` still has no binder after restructuring: the back edge spans more than its own label's tail (R-YL2)` };
  return { ok: true, body: fixed, loops };
}
