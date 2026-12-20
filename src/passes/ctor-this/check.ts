// ctor-this checker -- docs/specs/passes/26-ctor-this.md section 7.
//
// Three obligations. (1) Independent re-derivation: recompute `foldAll(before)`
// and require the writer's output to equal it statement for statement, so an
// edit outside the constructor bodies this rung declared fails here. (2) The
// class-definition effect sequence is UNCHANGED -- not "changed modulo a
// declared deletion" as class-recover's is, because every statement this rung
// touches lives inside a method body, and `effectSequence` deliberately does
// not evaluate one (`src/passes/ast.ts`, the `class` case: only `extends`,
// computed keys and field initialisers run at class-definition time). Any
// difference at all means the rewrite escaped the constructor. (3) No new free
// name (bar the global `Object`), and the result still parses -- `this` is not a name, so the deleted
// register may never come back as a capture.
import type { Stmt } from "../ast.ts";
import { effectSequence, freeNames, parses } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { foldAll, scopeOf } from "./match.ts";

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  const rebuilt = foldAll(before, undefined, scopeOf(ctx));
  if (rebuilt.folded.length === 0) return { ok: false, reason: "ctor-this produced no constructor to re-derive" };
  if (rebuilt.after.length !== after.length) return { ok: false, reason: "ctor-this changed a statement count the re-derived fold does not account for" };
  for (let i = 0; i < after.length; i++) {
    if (rebuilt.after[i] === after[i]) continue;
    if (JSON.stringify(rebuilt.after[i]) !== JSON.stringify(after[i])) return { ok: false, reason: `ctor-this rewrote statement ${i} differently from its own re-derivation` };
  }
  if (JSON.stringify(effectSequence(after)) !== JSON.stringify(effectSequence(before))) return { ok: false, reason: "ctor-this changed the class-definition effect sequence" };
  const beforeFree = freeNames(before);
  // The seeded fold's `Object.defineProperties(this, Object.
  // getOwnPropertyDescriptors({...}))` (hunt9-1214) names the global
  // `Object`; free in `after` means nothing in scope shadows it, so it is
  // the intrinsic the emitter's own `Object.create` lowering already uses.
  for (const name of freeNames(after)) if (!beforeFree.has(name) && name !== "Object") return { ok: false, reason: `ctor-this introduced the free name ${name}` };
  if (!parses(after)) return { ok: false, reason: "ctor-this produced a body that does not parse" };
  return { ok: true };
}
