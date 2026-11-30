// web-dead-store check (docs/specs/passes/35-web-dead-store.md section 6):
// the deletions re-derived from `before` must reproduce `after` exactly, and
// every deleted statement is re-verified here with the check's own
// predicates (never `match`'s): a register/web name, read nowhere in the
// frame, an effect-free value, and an `init` only as the name's sole write.
import type { Expr, Stmt } from "../ast.ts";
import { applyAnalysis, freeNames, identUses, isRegisterName, parses, sameFrameBody, stmtLists } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { match } from "./match.ts";

const SHIM = "__hbc_HermesInternal";

class CheckFail extends Error {}

function frameCount(fnBody: readonly Stmt[], name: string): { reads: number; writes: number } {
  const bodies = [fnBody, ...fnBody.map(sameFrameBody).filter((b): b is readonly Stmt[] => b !== null)];
  let reads = 0;
  let writes = 0;
  for (const b of bodies) {
    const u = identUses(b, name);
    reads += u.reads + u.nested;
    writes += u.writes;
  }
  return { reads, writes };
}

function cannotThrow(prev: Stmt | undefined, v: Expr): boolean {
  if (v.k === "lit") return true;
  if (v.k === "ident") return v.name === SHIM;
  if (v.k !== "member" || v.computed || v.prop.k !== "lit") return false;
  if (v.obj.k === "ident" && v.obj.name === SHIM) return true;
  return v.obj.k === "ident" && prev !== undefined && prev.k === "expr" && prev.expr.k === "assign" && prev.expr.target.k === "ident" && prev.expr.target.name === v.obj.name && prev.expr.value.k === "ident" && prev.expr.value.name === SHIM;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  const m = match(before, ctx);
  if (m === null) return { ok: false, reason: "web-dead-store has no matching site to re-derive the deletions from" };
  if (JSON.stringify(applyAnalysis(before, m.data)) !== JSON.stringify(after)) return { ok: false, reason: "web-dead-store's result is not exactly the declared deletions applied to `before`" };
  try {
    for (const list of stmtLists(before, { sameFrame: true })) {
    list.forEach((s, k) => {
      if (!m.data.deadStores.has(s)) return;
      const name = s.k === "init" ? s.name : s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" ? s.expr.target.name : null;
      const value = s.k === "init" ? s.value : s.k === "expr" && s.expr.k === "assign" ? s.expr.value : null;
      if (name === null || value === null || !isRegisterName(name)) throw new CheckFail(`deleted a statement that is not a register store`);
      // Reads are counted in `after`: a namespace store `rM = shim` whose only
      // reader was a deleted `rN = rM.p` is dead once that read is gone, and
      // every deleted value is itself re-checked below.
      if (frameCount(after, name).reads !== 0) throw new CheckFail(`deleted a store to ${name}, which is read`);
      if (s.k === "init" && frameCount(before, name).writes !== 1) throw new CheckFail(`deleted the declaring init of ${name}, which has other writes`);
      if (!cannotThrow(k > 0 ? list[k - 1] : undefined, value)) throw new CheckFail(`deleted a store to ${name} whose value may have an effect`);
    });
    }
  } catch (e) {
    if (e instanceof CheckFail) return { ok: false, reason: `web-dead-store ${e.message}` };
    throw e;
  }
  if (!parses(after)) return { ok: false, reason: "web-dead-store result does not parse" };
  const freeBefore = freeNames(before);
  for (const n of freeNames(after)) if (!freeBefore.has(n)) return { ok: false, reason: `web-dead-store introduced a new free name: ${n}` };
  return { ok: true };
}

