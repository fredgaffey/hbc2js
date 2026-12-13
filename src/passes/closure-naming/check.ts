// closure-naming checker -- docs/specs/passes/38-closure-naming.md section 4.
// Independent re-derivation: the verdicts are recomputed from `before` and the
// rename re-applied; `after` must be exactly that, parse, and contain no
// renamed slot name anywhere (a nested body the rename missed would read an
// undeclared name).
import type { Stmt } from "../ast.ts";
import { jsonEqual, parses, walk } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { classify } from "./match.ts";
import type { ClosureRename } from "./match.ts";
import { applyRenames } from "./rewrite.ts";

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  const renames: ClosureRename[] = [];
  for (const r of classify(before, ctx)) if (r.ok) renames.push(r.rename);
  if (renames.length === 0) return { ok: false, reason: "re-derivation found no closure slot to name" };
  if (!jsonEqual(applyRenames(before, renames), after)) return { ok: false, reason: "after is not the re-derived rename" };
  const gone = new Set(renames.map((r) => r.slotName));
  let left: string | null = null;
  walk(after, { expr: (e) => { if (e.k === "ident" && gone.has(e.name)) left = e.name; } });
  if (left !== null) return { ok: false, reason: `renamed slot ${left as string} still referenced` };
  if (!parses(after)) return { ok: false, reason: "does not parse" };
  return { ok: true };
}
