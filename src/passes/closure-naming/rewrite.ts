// closure-naming writer -- docs/specs/passes/36-closure-naming.md section 3.
// Deletes each `slot = name;` store and the slot from its `let`, then renames
// every `slot` identifier in the whole owner body (nested closures included)
// to the closure's own name: the hoisted declaration IS the slot's value.
import type { Stmt } from "../ast.ts";
import { mapStmts } from "../ast.ts";
import type { PassContext } from "../types.ts";
import type { ClosureNamingMatch, ClosureRename } from "./match.ts";

export function applyRenames(body: readonly Stmt[], renames: readonly ClosureRename[]): readonly Stmt[] {
  const to = new Map(renames.map((r) => [r.slotName, r.name]));
  const drop = new Set(renames.map((r) => r.storeIndex));
  const kept: Stmt[] = [];
  body.forEach((s, i) => {
    if (drop.has(i)) return;
    if (s.k === "decl" && s.names.some((n) => to.has(n))) {
      const names = s.names.filter((n) => !to.has(n));
      if (names.length > 0) kept.push({ ...s, names });
      return;
    }
    kept.push(s);
  });
  return mapStmts(kept, (s) => s, (e) => (e.k === "ident" && to.has(e.name) ? { ...e, name: to.get(e.name)! } : e));
}

export function rewrite(m: ClosureNamingMatch, _ctx: PassContext): readonly Stmt[] {
  return applyRenames(m.root, m.data.renames);
}
