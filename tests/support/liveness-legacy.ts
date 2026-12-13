// FROZEN ORACLE -- do not edit to make a test pass, never import from src/.
//
// The register-liveness formulas exactly as they stood BEFORE deepen-liveness
// item 2 (commit 2569e8d3, src/passes/ast.ts / src/passes/liveness.ts), copied
// verbatim so the corpus differential in liveness-module.test.ts compares the
// liveness module against an independent statement of the rule rather than
// against itself (prelanding-liveness finding 1; the liveness plan's LV9
// frozen reference, brought forward). Item 2 moved every all-edges answer
// onto one helper (ast-walk.ts liveAfterTail); this file keeps the two
// formulas it replaced:
//   legacyStoreLiveAfter: liveOnEntry(rest ++ continuationAfter) || exception edge
//   legacyExceptionLiveRegisters: the exception-edge set, its own copy
// Only the composition and the exception-edge walk are frozen; the leaf
// primitives (liveOnEntry, continuationAfter, registerUses, leavesEarly,
// handlerEndsAbruptly, sameFrameBody) come from the facade, unchanged by
// item 2.
//
// BLIND SPOT: because the oracle shares those leaves, the differential checks
// only how they are composed. It CANNOT catch a rule change in a shared leaf
// helper (liveOnEntry's kill rule and leavesEarly's early-exit cut;
// continuationAfter's loop/label/switch/finalizer/sameFrame edges;
// registerUses/stmtRegisterUses reads, closure capture; handlerEndsAbruptly;
// sameFrameBody generator resume; walk/defUseWalk traversal and the stmt-shape
// table), since both sides move together. It also runs at v99 only, so
// generator resume lists (v84-v96) never reach it. A deliberate rule change in src/ must update this copy in the same
// commit, with the reason; any other difference is a regression.
import type { Stmt } from "../../src/emit/ast.ts";
import { continuationAfter, handlerEndsAbruptly, leavesEarly, liveOnEntry, registerUses, sameFrameBody } from "../../src/passes/ast.ts";

/** Pre-item-2 `storeLiveAfter` (2569e8d3 ast.ts:1923): may the value `reg`
 *  holds after `list[i]` be read on any edge? `tail` defaults to the rest of
 *  `list` (the pre-item-2 `regDeadAfterTail` passed its own). */
export function legacyStoreLiveAfter(fnBody: readonly Stmt[], list: readonly Stmt[], i: number, reg: string, tail: readonly Stmt[] = list.slice(i + 1)): boolean {
  if (liveOnEntry([...tail, ...continuationAfter(fnBody, list)]).has(reg)) return true;
  return legacyExceptionLiveRegisters(fnBody, list).has(reg);
}

const NO_REGS: ReadonlySet<string> = new Set();
const exceptionLiveMemo = new WeakMap<readonly Stmt[], Map<readonly Stmt[], ReadonlySet<string>>>();

/** Pre-item-2 `exceptionLiveRegisters` (2569e8d3 ast.ts:740), verbatim. */
export function legacyExceptionLiveRegisters(fnBody: readonly Stmt[], list: readonly Stmt[]): ReadonlySet<string> {
  if (list === fnBody) return NO_REGS;
  let m = exceptionLiveMemo.get(fnBody);
  if (m === undefined) {
    const out = new Map<readonly Stmt[], ReadonlySet<string>>();
    // Live-in of a handler/finalizer: a register read anywhere before a
    // top-level plain store has (definitely) redefined it. Writes nested in
    // control flow never count as a def, so this only over-approximates.
    const readsOf = (stmts: readonly Stmt[]): Set<string> => {
      const r = new Set<string>();
      const defined = new Set<string>();
      const note = (part: readonly Stmt[]): void => {
        for (const [name, u] of registerUses(part)) if (u.reads > 0 && !defined.has(name)) r.add(name);
      };
      for (const s of stmts) {
        if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") {
          note([{ k: "expr", expr: s.expr.value }]);
          defined.add(s.expr.target.name);
        } else note([s]);
      }
      return r;
    };
    const handlerLiveIn = (t: Extract<Stmt, { k: "try" }>): Set<string> => {
      const handler = t.handler;
      const r = readsOf(handler);
      if (t.hasCatch === false || handlerEndsAbruptly(handler)) return r;
      // Only a store no earlier handler statement can `break`/`continue`
      // past kills for the continuation (liveness-review-1213, fixture 980:
      // `catch { if (c) break L; r = 0; }` reaches after `L` without it).
      const defined = new Set<string>();
      for (const h of handler) {
        if (h.k === "expr" && h.expr.k === "assign" && h.expr.target.k === "ident") defined.add(h.expr.target.name);
        else if (leavesEarly(h)) break;
      }
      for (const [name, u] of registerUses(continuationAfter(fnBody, handler))) if (u.reads > 0 && !defined.has(name)) r.add(name);
      return r;
    };
    const union = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> => (b.size === 0 ? a : a.size === 0 ? b : new Set([...a, ...b]));
    const visit = (l: readonly Stmt[], live: ReadonlySet<string>): void => {
      if (live.size > 0) out.set(l, live);
      for (const s of l) {
        switch (s.k) {
          case "return": {
            const resume = sameFrameBody(s);
            if (resume !== null) visit(resume, live);
            break;
          }
          case "if":
            visit(s.then, live);
            visit(s.else, live);
            break;
          case "while":
          case "do-while":
          case "for":
          case "for-in":
          case "for-of":
          case "labeled":
          case "iife":
            visit(s.body, live);
            break;
          case "try": {
            const fin = readsOf(s.finalizer ?? []);
            // A handler that can finish normally (or `continue`/`break` out,
            // e.g. a state-machine `catch` that sets `__state` and re-enters
            // the dispatch loop) hands the exception path to whatever runs
            // after it, so those reads are live into the block too
            // (fuzz2-1130, fixture 690).
            visit(s.block, union(live, union(handlerLiveIn(s), fin)));
            visit(s.handler, union(live, fin));
            visit(s.finalizer ?? [], live);
            break;
          }
          case "switch":
            for (const c of s.cases) visit(c.body, live);
            break;
          default:
            break;
        }
      }
    };
    visit(fnBody, NO_REGS);
    m = out;
    exceptionLiveMemo.set(fnBody, m);
  }
  return m.get(list) ?? NO_REGS;
}
