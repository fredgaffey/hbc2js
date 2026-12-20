// destructure array matcher: done/value flow tagging, fused-next peeling and
// shared-tail inlining (moved verbatim from match.ts, slice M3 of the ast/match/lower split design).
import type { Expr, Stmt } from "../ast.ts";
import { defUse, isRegisterName, mapStmts, walk } from "../ast.ts";
import { asCallAssign, asCopy, asTailBreakGuard, asTupleRead, isIdent } from "./shapes.ts";
import { isLitText, NO_STORE } from "./array-stages.ts";

/** §8.2: the scratch registers a run copies its next-method register into
 *  (`rX = rNext`, at most one step each); written by the run, so a stale
 *  read after it is a state escape like any other internal register. */
/** §8.2: an element target is a register or a plain named binding the
 *  emitter declared (a closure-captured `_eN_k`, a named local) — never an
 *  emitter-internal `__` name. A named binding's commit is a visible store,
 *  so `check`'s expansion emits it at its position in the protocol. */
export function isBindingTarget(name: string): boolean {
  return isRegisterName(name) || (/^[A-Za-z_$][\w$]*$/.test(name) && !name.startsWith("__") && name !== "undefined" && name !== "arguments" && name !== "eval");
}

export function nextFnAliases(run: readonly Stmt[], rNextFn: string): readonly string[] {
  const out = new Set<string>();
  const walk = (xs: readonly Stmt[]): void => {
    for (const [k, x] of xs.entries()) {
      if (x.k === "labeled") walk(x.body);
      else if (x.k === "if") {
        walk(x.then);
        walk(x.else);
      } else {
        const c = asCopy(x);
        const next = xs[k + 1];
        const step = next === undefined ? null : asCallAssign(next);
        if (c !== null && c.from === rNextFn && step !== null && step.callee === "__hbc_iterNext" && step.args.length === 2 && isIdent(step.args[1]!) && step.args[1].name === c.to) out.add(c.to);
      }
    }
  };
  walk(run);
  return [...out];
}

export const isBeginStmt = (s: Stmt): boolean => {
  const c = asCallAssign(s);
  return c !== null && c.callee === "__hbc_iterBegin";
};

/** §8.3: the statements of a labeled anchor before its top-level
 *  `__hbc_iterBegin`, when they can leave the label unchanged: none names
 *  the label in a `break`/`continue` (a labeled block only intercepts its
 *  own label's break) and none is a declaration (the block scopes them). */
export function peelableLead(anchor: Stmt): readonly Stmt[] | null {
  if (anchor.k !== "labeled") return null;
  const b = anchor.body.findIndex(isBeginStmt);
  if (b <= 0) return null;
  const lead = anchor.body.slice(0, b);
  let ok = true;
  walk(lead, { stmt: (s) => {
    if ((s.k === "break" || s.k === "continue") && s.label === anchor.label) ok = false;
  } });
  for (const s of lead) if (s.k === "decl" || s.k === "init" || s.k === "func" || s.k === "classdecl" || s.k === "raw" || s.k === "labeled" && s.label === anchor.label) ok = false;
  return ok ? lead : null;
}

/** §8.5: the next-method name a fused first step is viewed under. Not a
 *  register and never emitted, so no later step can thread it: a fused site
 *  is necessarily a single-element pattern. */
export const FUSED_NEXT = "__hbc_fusedNext";

/** §8.5: a single-element pattern's first step reads the begin tuple
 *  directly, `__t = begin(x); __t = __hbc_iterNext(__t[0], __t[1]); v =
 *  __t[0]; rI = __t[1]`. Views it as the threaded form `rI = __t[0];
 *  FUSED_NEXT = __t[1]; __t = __hbc_iterNext(rI, FUSED_NEXT)`: same calls
 *  and tuple reads in the same order, and the extra early write of `rI` is
 *  read only by the step (the next write of `rI` is the step's own tuple
 *  read). Returns null when the body has no fused first step. */
export function unfusedFirstStep(body: readonly Stmt[]): readonly Stmt[] | null {
  const b = body.findIndex(isBeginStmt);
  if (b < 0) return null;
  const begin = asCallAssign(body[b]!)!;
  const step = body[b + 1] === undefined ? null : asCallAssign(body[b + 1]!);
  if (step === null || step.callee !== "__hbc_iterNext" || step.to !== begin.to || step.args.length !== 2) return null;
  const tupleArg = (e: Expr, i: number): boolean => e.k === "member" && e.computed && isIdent(e.obj) && e.obj.name === begin.to && e.prop.k === "lit" && e.prop.text === String(i);
  if (!tupleArg(step.args[0]!, 0) || !tupleArg(step.args[1]!, 1)) return null;
  if (body[b + 2] === undefined || asTupleRead(body[b + 2]!, begin.to, 0) === null) return null;
  const rI = body[b + 3] === undefined ? null : asTupleRead(body[b + 3]!, begin.to, 1);
  if (rI === null || !isRegisterName(rI)) return null;
  const tmp: Expr = { k: "ident", name: begin.to };
  const read = (to: string, i: number): Stmt => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name: to }, value: { k: "member", obj: tmp, prop: { k: "lit", text: String(i) }, computed: true } } });
  const call: Stmt = { k: "expr", expr: { k: "assign", target: tmp, value: { k: "call", callee: { k: "ident", name: "__hbc_iterNext" }, args: [{ k: "ident", name: rI }, { k: "ident", name: FUSED_NEXT }] } } };
  return [...body.slice(0, b + 1), read(rI, 0), read(FUSED_NEXT, 1), call, ...body.slice(b + 2)];
}

/** §8.9 (destr-1213): register facts along the paths of one defaulted unit.
 *  `done` = holds the iterator's done flag *for this element*; `val` = holds
 *  this element's value (`undefined` when the iterator was already done). */
type Tag = "done" | "val";
export type Flow = Map<string, Tag>;
export const joinFlows = (fs: readonly Flow[]): Flow | null => {
  if (fs.length === 0) return null;
  const out = new Map(fs[0]!);
  for (const f of fs.slice(1)) for (const [r, t] of out) if (f.get(r) !== t) out.delete(r);
  return out;
};
/** Walks `body` from `state`, recording the state at every `break L` (and
 *  `if (x) break L`) into `exits`. `special` overrides a statement's effect
 *  on the facts. Returns the fall-through state, `null` when every path left,
 *  or `"bad"` for a statement outside the unit's small grammar. */
export function walkFlow(body: readonly Stmt[], state0: Flow, exits: Map<string, Flow[]>, special: ReadonlyMap<Stmt, (f: Flow) => void>): Flow | null | "bad" {
  let state = new Map(state0);
  const exit = (l: string, f: Flow): void => {
    exits.set(l, [...(exits.get(l) ?? []), new Map(f)]);
  };
  for (const s of body) {
    const sp = special.get(s);
    if (sp !== undefined) {
      sp(state);
      continue;
    }
    if (s.k === "break" && s.label !== null) {
      exit(s.label, state);
      return null;
    }
    if (s.k === "if" && s.else.length === 0 && s.then.length === 1 && s.then[0]!.k === "break" && s.then[0]!.label !== null) {
      exit(s.then[0]!.label, state);
      continue;
    }
    if (s.k === "labeled") {
      const inner = walkFlow(s.body, state, exits, special);
      if (inner === "bad") return "bad";
      const fs = [...(exits.get(s.label) ?? []), ...(inner !== null ? [inner] : [])];
      exits.delete(s.label);
      const j = joinFlows(fs);
      if (j === null) return null;
      state = j;
      continue;
    }
    if (s.k !== "expr") return "bad";
    const c = asCopy(s);
    for (const [name, du] of defUse([s])) if (du.defs.length > 0) state.delete(name);
    if (c !== null && state0 !== undefined) {
      const t = state.get(c.from);
      if (t !== undefined) state.set(c.to, t);
    }
  }
  return state;
}
export const tagsOf = (f: Flow | null, t: Tag): Set<string> => new Set([...(f ?? new Map<string, Tag>())].filter(([, x]) => x === t).map(([r]) => r));

/** §8.11: the one register copy a shared-close handler may make before the
 *  close test (`rF = rDk`): a done flag of this element into a fresh
 *  register that is not the exception register. Returns `rF`. */
export function flagCopy(s: Stmt | undefined, rX: string, doneOk: ReadonlySet<string>): string | null {
  const c = s === undefined ? null : asCopy(s);
  if (c === null || !isRegisterName(c.to) || c.to === rX || c.from === rX || !doneOk.has(c.from)) return null;
  return c.to;
}

/** §8.11 (destrmerge-1213): HBC 98+ share ONE abrupt-close block between
 *  the tries of a pattern. `L0: { ...run...; continuation }` is followed by
 *  the tail `Lc: { if (rF) break Lc; [rI = it;] __hbc_iterClose(rI, true);
 *  break Lc; } throw rE;`, and every handler ends `break L0`. When `L0`'s
 *  body never completes normally and every reference to `L0` is the last
 *  statement of a catch, the tail runs only after those breaks, so
 *  inlining it at each of them, unwrapping `L0` and dropping the tail is
 *  an exact rewrite: each handler becomes the §8.9 one (plus the flag
 *  copy). Returns the inlined list and the indices (into it) of the
 *  top-level statements holding an inlined handler, or `null`. */
export function inlineSharedTail(list: readonly Stmt[], p: number): { readonly list: readonly Stmt[]; readonly hits: readonly number[] } | null {
  const l0 = list[p];
  const lc = list[p + 1];
  const th = list[p + 2];
  if (l0 === undefined || l0.k !== "labeled" || lc === undefined || lc.k !== "labeled" || th === undefined || th.k !== "throw" || !isIdent(th.arg) || !isRegisterName(th.arg.name)) return null;
  // The tail: close-if-not-done, then rethrow; nothing else.
  const g = asTailBreakGuard(lc.body[0] ?? NO_STORE, lc.label);
  if (g === null || !isIdent(g) || !isRegisterName(g.name)) return null;
  const equiv = new Set<string>();
  let ci = 1;
  for (; ci < lc.body.length - 2; ci++) {
    const c = asCopy(lc.body[ci]!);
    if (c === null || !isRegisterName(c.to) || !isRegisterName(c.from)) return null;
    equiv.add(c.to);
  }
  const cl = lc.body[ci];
  const bk = lc.body[ci + 1];
  if (cl === undefined || cl.k !== "expr" || cl.expr.k !== "call" || !isIdent(cl.expr.callee) || cl.expr.callee.name !== "__hbc_iterClose" || cl.expr.args.length !== 2 || !isLitText(cl.expr.args[1]!, "true")) return null;
  if (bk === undefined || bk.k !== "break" || bk.label !== lc.label || ci + 2 !== lc.body.length) return null;
  // L0's body never completes normally.
  const last = l0.body[l0.body.length - 1];
  if (last === undefined || !(last.k === "return" || last.k === "throw" || (last.k === "break" && last.label !== null && last.label !== l0.label))) return null;
  let seen = 0;
  let inlined = 0;
  const hitTops = new Set<number>();
  let top = -1;
  const fs = (s: Stmt): Stmt => {
    if ((s.k === "break" || s.k === "continue") && s.label === l0.label) seen++;
    if (s.k === "func" || s.k === "classdecl") return s;
    if (s.k === "try" && s.param !== null) {
      const hl = s.handler[s.handler.length - 1];
      if (hl !== undefined && hl.k === "break" && hl.label === l0.label) {
        inlined++;
        hitTops.add(top);
        return { ...s, handler: [...s.handler.slice(0, -1), lc, th] };
      }
    }
    return s;
  };
  const body: Stmt[] = [];
  for (const [i, s] of l0.body.entries()) {
    top = i;
    body.push(mapStmts([s], fs)[0]!);
  }
  if (inlined === 0 || seen !== inlined) return null;
  return { list: [...list.slice(0, p), ...body, ...list.slice(p + 3)], hits: [...hitTops].map((i) => p + i) };
}
