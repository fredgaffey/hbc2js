// global-var-read checker: re-derive the one statement from `before` alone
// and require the identical result, then the structural obligations.
import type { Stmt } from "../ast.ts";
import { freeNames, parses } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { envOf, foldStmt } from "./match.ts";

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  const env = envOf(ctx);
  if (env === null) return { ok: false, reason: "global-var-read: no module view to re-derive declared globals" };
  if (before.length !== after.length) return { ok: false, reason: "global-var-read changed the statement count" };
  const changed = after.map((s, k) => (s === before[k] ? -1 : k)).filter((k) => k >= 0);
  if (changed.length !== 1) return { ok: false, reason: "global-var-read must rewrite exactly one statement" };
  const k = changed[0]!;
  const fnBody = ctx.fnBody ?? before;
  const r = foldStmt(before, fnBody, k, env);
  if (r === null) return { ok: false, reason: "global-var-read: the statement has no foldable declared-global read" };
  if (JSON.stringify(r.stmt) !== JSON.stringify(after[k])) return { ok: false, reason: "global-var-read rewrote the statement differently from its re-derivation" };
  const allowed = new Set([...freeNames(before), ...r.names]);
  for (const n of freeNames(after)) if (!allowed.has(n)) return { ok: false, reason: `global-var-read introduced the free name ${n}` };
  if (!parses(after)) return { ok: false, reason: "global-var-read produced a body that does not parse" };
  return { ok: true };
}
