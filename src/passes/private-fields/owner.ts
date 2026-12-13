// private-fields: which recovered class owns a private name (spec 24 section
// 12a, classbase-1213). Pure over the AST; not wired yet -- `findClass` in
// `./match.ts` still folds only a frame that holds exactly one class. The
// compute lane swaps `foldOne`'s and `./methods.ts`'s `findClass(before)` for
// `ownerClassOfPrivateName(before, candidate.envName)`.
//
// A private name is lexically scoped to one class body: only that body (and
// classes nested inside it) can mention `#x`. hermesc creates the name in the
// enclosing frame (`_e0_0 = __hbc_privName("#x")`) and every member reads it
// through that env slot, and the owner's constructor is where the field or
// brand is installed (`__hbc_privAdd(this, <slot>, ...)`). So the owner is the
// one outermost class whose subtree mentions the slot, and its constructor must
// mention it too. Anything else is a shape this rung has not measured: refuse.
import type { Expr, Stmt } from "../ast.ts";
import { identUses, walk } from "../ast.ts";

type ClassExpr = Extract<Expr, { k: "class" }>;

export type OwnerResult =
  | { readonly owner: ClassExpr }
  | { readonly refused: "no-class" | "no-owner" | "ambiguous-owner" | "owner-without-install" };

function classesIn(stmts: readonly Stmt[]): ClassExpr[] {
  const found: ClassExpr[] = [];
  walk(stmts, { expr: (e) => { if (e.k === "class") found.push(e); } });
  return found;
}

function mentions(cls: ClassExpr, slot: string): boolean {
  const u = identUses([{ k: "expr", expr: cls }], slot);
  return u.reads + u.writes + u.nested > 0; // member bodies are nested funcs
}

function ctorOf(cls: ClassExpr): readonly Stmt[] | null {
  const m = cls.members.find((m) => m.kind === "method" && !m.static && m.key.k === "ident" && m.key.name === "constructor");
  return m !== undefined && m.value !== null && m.value.k === "func" ? m.value.body : null;
}

/** The class that owns the private name stored in env slot `slot`.
 *  Exactly one class in `stmts` is returned as-is (the old `findClass`
 *  behaviour; `foldOne` still applies every per-name refusal to it). */
export function ownerClassOfPrivateName(stmts: readonly Stmt[], slot: string): OwnerResult {
  const all = classesIn(stmts);
  if (all.length === 0) return { refused: "no-class" };
  if (all.length === 1) return { owner: all[0]! };
  const nested = new Set<ClassExpr>();
  for (const c of all) for (const n of classesIn([{ k: "expr", expr: c }])) if (n !== c) nested.add(n);
  const mentioning = all.filter((c) => !nested.has(c) && mentions(c, slot));
  if (mentioning.length === 0) return { refused: "no-owner" };
  if (mentioning.length > 1) return { refused: "ambiguous-owner" };
  const owner = mentioning[0]!;
  const ctor = ctorOf(owner);
  const inCtor = ctor === null ? null : identUses(ctor, slot);
  if (inCtor === null || inCtor.reads + inCtor.nested === 0) return { refused: "owner-without-install" };
  return { owner };
}
