// closure-naming writer -- docs/specs/passes/38-closure-naming.md section 3.
// v1: deletes each `slot = name;` store and the slot from its `let`, then renames
// every `slot` identifier in the whole owner body (nested closures included)
// to the closure's own name: the hoisted declaration IS the slot's value.
// Since spec 38 section 7 the declaration is removed and the store becomes
// `NAME = function ...` at its site (and v3 renames in place, section 6).
import type { Expr, Stmt } from "../ast.ts";
import { mapStmts } from "../ast.ts";
import type { PassContext } from "../types.ts";
import type { ClosureNamingMatch, ClosureRename } from "./match.ts";
import { identIn } from "./match.ts";

export function applyRenames(body: readonly Stmt[], renames: readonly ClosureRename[]): readonly Stmt[] {
  const to = new Map(renames.map((r) => [r.slotName, r.name]));
  // v3 (spec 38 section 7): an expression-shape store is replaced in place by
  // `slot = function [NAME]...` (renamed below), its alias copy deleted, and
  // the slot's `let` kept (it becomes `let NAME`). The inner name is dropped
  // unless the function mentions it: assignment to an identifier gives an
  // anonymous function expression that `.name` (NamedEvaluation).
  const replace = new Map<Stmt, Stmt>();
  const drop = new Set<Stmt>();
  const keepDecl = new Set<string>();
  const dropDecl = new Set<string>();
  for (const r of renames) {
    if (r.expr === undefined) { drop.add(r.store); continue; }
    const f = r.expr.fn;
    // Identifier-exact (fixture 970): a JSON text search kept the name of a
    // closure called `k` (every node's kind key), so its renamed slot reads
    // bound to the function-expression name and hermesc gave it a new slot.
    const self = identIn(f, r.name);
    const st = r.store as Stmt & { k: "expr" };
    replace.set(r.store, { ...st, expr: { ...(st.expr as Expr & { k: "assign" }), value: self ? f : { ...f, name: null } } });
    if (r.expr.alias !== null) drop.add(r.expr.alias);
    if (r.expr.hoisted !== undefined) drop.add(r.expr.hoisted);
    if (r.expr.aliasName !== null) dropDecl.add(r.expr.aliasName);
    keepDecl.add(r.slotName);
  }
  const kept: Stmt[] = [];
  body.forEach((s0) => {
    if (drop.has(s0)) return;
    const s = replace.get(s0) ?? s0;
    if (s.k === "labeled" || s.k === "try") return void kept.push(dropStores(s, drop, replace));
    if (s.k === "decl" && s.names.some((n) => (to.has(n) && !keepDecl.has(n)) || dropDecl.has(n))) {
      const names = s.names.filter((n) => !((to.has(n) && !keepDecl.has(n)) || dropDecl.has(n))).map((n) => (keepDecl.has(n) ? to.get(n)! : n));
      if (names.length > 0) kept.push({ ...s, names });
      return;
    }
    if (s.k === "decl" && s.names.some((n) => keepDecl.has(n))) return void kept.push({ ...s, names: s.names.map((n) => (keepDecl.has(n) ? to.get(n)! : n)) });
    kept.push(s);
  });
  return mapStmts(kept, (s) => s, (e) => (e.k === "ident" && to.has(e.name) ? { ...e, name: to.get(e.name)! } : e));
}

/** A store under a labeled/`try` block (spec 38 section 5) is removed in place. */
function dropStores(s: Stmt, drop: ReadonlySet<Stmt>, replace: ReadonlyMap<Stmt, Stmt> = new Map()): Stmt {
  const inner = (list: readonly Stmt[]): readonly Stmt[] => {
    const out = list.filter((x) => !drop.has(x)).map((x) => replace.get(x) ?? x).map((x) => (x.k === "labeled" || x.k === "try" ? dropStores(x, drop, replace) : x));
    return out.length === list.length && out.every((x, i) => x === list[i]) ? list : out;
  };
  if (s.k === "labeled") { const b = inner(s.body); return b === s.body ? s : { ...s, body: b }; }
  if (s.k === "try") { const b = inner(s.block); return b === s.block ? s : { ...s, block: b }; }
  return s;
}

export function rewrite(m: ClosureNamingMatch, _ctx: PassContext): readonly Stmt[] {
  return applyRenames(m.root, m.data.renames);
}
