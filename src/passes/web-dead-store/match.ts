// web-dead-store matcher — docs/specs/passes/35-web-dead-store.md (R19).
//
// One site, the whole function body. After `reg-split` every register web
// has its own name, so a store to a name that is read nowhere in the frame
// is dead outright, whatever the control flow between store and frame end.
// Only stores whose value cannot throw or run user code are deleted: a
// literal, the decompiler's prelude shim `__hbc_HermesInternal` (a plain data
// object, src/runtime/helpers.ts), a named property of it, or `rM.p` right
// after `rM = __hbc_HermesInternal` in the same list (R18's argument).
import type { Expr, Stmt } from "../ast.ts";
import type { DeadStoreAnalysis as Analysis } from "../ast.ts";
import { applyAnalysis, isRegisterName, registerUses, sameFrameBody, stmtLists } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";

const SHIM = "__hbc_HermesInternal";
const isShim = (e: Expr): boolean => e.k === "ident" && e.name === SHIM;

/** `X = V` / `let X = V` with `X` a register (or web) name. */
export function storeOf(s: Stmt | undefined): { readonly reg: string; readonly value: Expr; readonly init: boolean } | null {
  if (s === undefined) return null;
  if (s.k === "init") return isRegisterName(s.name) ? { reg: s.name, value: s.value, init: true } : null;
  if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident" || !isRegisterName(s.expr.target.name)) return null;
  return { reg: s.expr.target.name, value: s.expr.value, init: false };
}

function effectFree(list: readonly Stmt[], k: number, v: Expr): boolean {
  if (v.k === "lit" || isShim(v)) return true;
  if (v.k !== "member" || v.computed || v.prop.k !== "lit") return false;
  if (isShim(v.obj)) return true;
  if (v.obj.k !== "ident") return false;
  const prev = storeOf(k > 0 ? list[k - 1] : undefined);
  return prev !== null && !prev.init && prev.reg === v.obj.name && isShim(prev.value);
}

/** Reads and writes per register name over the frame: `fnBody` plus the
 *  `sameFrame` resume closure's body (added on top, so a count that already
 *  saw through the closure only over-counts, which only keeps stores). */
function frameUses(fnBody: readonly Stmt[]): { reads(n: string): number; writes(n: string): number } {
  const maps = [registerUses(fnBody)];
  for (const s of fnBody) {
    const b = sameFrameBody(s);
    if (b !== null) maps.push(registerUses(b));
  }
  return {
    reads: (n) => maps.reduce((t, m) => t + (m.get(n)?.reads ?? 0) + (m.get(n)?.nested ?? 0), 0),
    writes: (n) => maps.reduce((t, m) => t + (m.get(n)?.writes ?? 0), 0),
  };
}

function scan(fnBody: readonly Stmt[]): Analysis {
  const deadStores = new Set<Stmt>();
  const deadRegisters = new Map<Stmt, string>();
  // The frame-wide use counts are a full walk; most bodies hold no
  // effect-free register store at all, so they are built on first need.
  let frame: ReturnType<typeof frameUses> | undefined;
  for (const list of stmtLists(fnBody, { sameFrame: true })) {
    for (let k = 0; k < list.length; k++) {
      const st = storeOf(list[k]);
      if (st === null || !effectFree(list, k, st.value)) continue;
      const uses = (frame ??= frameUses(fnBody));
      if (uses.reads(st.reg) !== 0) continue;
      if (st.init && uses.writes(st.reg) !== 1) continue;
      deadStores.add(list[k]!);
      deadRegisters.set(list[k]!, st.reg);
    }
  }
  return { deadStores, deadRegisters };
}

/** Every dead store in `fnBody`, to a fixed point. */
export function analyzeWebDeadStores(fnBody: readonly Stmt[]): Analysis {
  const deadStores = new Set<Stmt>();
  const deadRegisters = new Map<Stmt, string>();
  let body = fnBody;
  for (;;) {
    const a = scan(body);
    if (a.deadStores.size === 0) return { deadStores, deadRegisters };
    for (const [s, r] of a.deadRegisters) {
      deadStores.add(s);
      deadRegisters.set(s, r);
    }
    body = applyAnalysis(body, a);
  }
}

export function match(list: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], Analysis> | null {
  if (list !== ctx.fnBody) return null;
  const a = analyzeWebDeadStores(list);
  if (a.deadStores.size === 0) return null;
  return { root: list, nodes: [list], data: a, at: { functionIndex: ctx.functionIndex, offset: 0 } };
}
