// closure-naming writer -- docs/specs/passes/38-closure-naming.md section 3.
// Deletes each `slot = name;` store and the slot from its `let`, then renames
// every `slot` identifier in the whole owner body (nested closures included)
// to the closure's own name: the hoisted declaration IS the slot's value.
import type { Stmt } from "../ast.ts";
import { mapStmts } from "../ast.ts";
import type { PassContext } from "../types.ts";
import type { ClosureNamingMatch, ClosureRename } from "./match.ts";

export function applyRenames(body: readonly Stmt[], renames: readonly ClosureRename[]): readonly Stmt[] {
  const to = new Map(renames.map((r) => [r.slotName, r.name]));
  const drop = new Set<Stmt>(renames.map((r) => r.store));
  const kept: Stmt[] = [];
  body.forEach((s) => {
    if (drop.has(s)) return;
    if (s.k === "labeled" || s.k === "try") return void kept.push(dropStores(s, drop));
    if (s.k === "decl" && s.names.some((n) => to.has(n))) {
      const names = s.names.filter((n) => !to.has(n));
      if (names.length > 0) kept.push({ ...s, names });
      return;
    }
    kept.push(s);
  });
  return mapStmts(kept, (s) => s, (e) => (e.k === "ident" && to.has(e.name) ? { ...e, name: to.get(e.name)! } : e));
}

/** A store under a labeled/`try` block (spec 38 section 5) is removed in place. */
function dropStores(s: Stmt, drop: ReadonlySet<Stmt>): Stmt {
  const inner = (list: readonly Stmt[]): readonly Stmt[] => {
    const out = list.filter((x) => !drop.has(x)).map((x) => (x.k === "labeled" || x.k === "try" ? dropStores(x, drop) : x));
    return out.length === list.length && out.every((x, i) => x === list[i]) ? list : out;
  };
  if (s.k === "labeled") { const b = inner(s.body); return b === s.body ? s : { ...s, body: b }; }
  if (s.k === "try") { const b = inner(s.block); return b === s.block ? s : { ...s, block: b }; }
  return s;
}

export function rewrite(m: ClosureNamingMatch, _ctx: PassContext): readonly Stmt[] {
  return applyRenames(m.root, m.data.renames);
}
