// try-tail checker. CF-preserving (00-LADDER section 4.3): same block
// multiset, and every obligation re-derived from `before` with walkers
// written separately from match.ts.
import type { Stmt } from "../../structure/ir.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { blocksMultiset, blocksOf, usesOf } from "../tree.ts";

function spread(s: Stmt, out: Stmt[]): Stmt[] {
  if (s.k === "seq") for (const c of s.body) spread(c, out);
  else out.push(s);
  return out;
}

/** May control leave `s` at its end? Conservative (`true` unless plainly not). */
function mayExitNormally(s: Stmt): boolean {
  if (s.k === "break" || s.k === "continue" || s.k === "return" || s.k === "throw" || s.k === "unreachable") return false;
  if (s.k === "seq") {
    for (const c of s.body) if (!mayExitNormally(c)) return false;
    return true;
  }
  if (s.k === "if") return mayExitNormally(s.then) || mayExitNormally(s.else);
  if (s.k === "labeled") return usesOf(s.body, s.label).breaks > 0 || mayExitNormally(s.body);
  if (s.k === "try") return s.finalizer !== undefined || mayExitNormally(s.handler) || mayExitNormally(s.body);
  return true;
}

export function check(before: Stmt, after: Stmt, ctx: PassContext): CheckResult {
  if (before.k !== "try") return { ok: false, reason: "check ran on a non-try node" };
  if (after.k !== "seq" || after.body.length < 2) return { ok: false, reason: "rewrite is not try-then-tail" };
  const t = after.body[0]!;
  if (t.k !== "try") return { ok: false, reason: "rewrite does not start with the try" };
  if (t.region !== before.region || t.cfgBlock !== before.cfgBlock || t.catchRegister !== before.catchRegister || t.handler !== before.handler) return { ok: false, reason: "try fields changed" };
  if (before.finalizer !== undefined || t.finalizer !== undefined || t.shape !== before.shape) return { ok: false, reason: "finalizer/shape present or changed" };
  const was = spread(before.body, []);
  const now = [...spread(t.body, []), ...after.body.slice(1)];
  if (was.length !== now.length || was.some((s, i) => s !== now[i])) return { ok: false, reason: "statements reordered or rebuilt" };
  const region = ctx.structured?.graph.cfg.regions[before.region];
  if (region === undefined) return { ok: false, reason: "no region" };
  for (const s of after.body.slice(1)) if (blocksOf(s).some((b) => region.bodyBlocks.has(b))) return { ok: false, reason: "moved a protected block out of the try" };
  if (!blocksOf(t.body).some((b) => region.bodyBlocks.has(b))) return { ok: false, reason: "try left with no protected block" };
  if (mayExitNormally(before.handler)) return { ok: false, reason: "handler can fall through into the moved tail" };
  const a = blocksMultiset(before);
  const b = blocksMultiset(after);
  if (a.size !== b.size || [...a].some(([k, v]) => b.get(k) !== v)) return { ok: false, reason: "block multiset changed" };
  return { ok: true };
}
