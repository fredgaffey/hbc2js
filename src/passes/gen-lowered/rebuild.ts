// gen-lowered (docs/specs/passes/37-gen-lowered.md sections 3.2-3.3): step 4
// for lowered generators with no handler slot (no source `try` around a
// yield) and no `yield*`: straight-line arms (3.2), arms that fork on a source
// `if` (3.3 (a)), user throws on the .next() path (3.3 (b)) and back edges
// (3.3 (c)). Pure: from the step-1/2 ArmGraph to the `function*` body.
//
// Each arm's next-path trace (plus the dispatch prologue `pre`) is split
// into protocol and user statements by a forward copy propagation:
//   * an assignment of a register to a PURE operand (literal, identifier,
//     the sent value `arguments[1]`/value param, the action) is dropped and
//     its operand substituted into later reads;
//   * before anything that may change what a dropped operand denotes (a
//     write to the name it reads, or any impure statement for slot/global
//     reads), the register is materialised as `r = operand;` if it is read
//     later on the path, else forgotten;
//   * everything else is a user statement, kept with its reads substituted.
// Proof obligation (section 3.2): a dropped statement writes only a register
// (registers die when the body returns, i.e. at every suspension) or a role
// slot / `__pc` (never read by a kept statement: checked, R-GL3), and each of
// its uses was replaced by an operand denoting the same value at that point.
// The S5 throw/return branches must drop to nothing but `throw <sent>` /
// `return {value: <sent>, done: true}` (else R-GL2): exactly what the native
// generator does for .throw()/.return() at a yield outside any try.
import type { Expr, Stmt } from "../ast.ts";
import { exprChildren, isRegisterName, mapExprChildren } from "../ast.ts";
import type { ArmGraph, ArmPath, GenRefusal, RefusalReason } from "./analyse.ts";

const SENT = "\u0000sent";
const ACTION = "\u0000action";
/** Async handler mode: a handler-slot write `handler = n` kept in place as
 *  `\u0000handler(n)` until `structureList` turns it into a try boundary. */
const HMARK = "\u0000handler";
const marker = (n: number): Stmt => ({ k: "expr", expr: { k: "call", callee: { k: "ident", name: HMARK }, args: [{ k: "lit", text: String(n) }] } });
function markerValue(s: Stmt): number | null {
  if (s.k !== "expr" || s.expr.k !== "call" || s.expr.callee.k !== "ident" || s.expr.callee.name !== HMARK) return null;
  const a = s.expr.args[0];
  return a?.k === "lit" ? Number(a.text) : null;
}
/** The catch binding of handler state k. */
const catchName = (k: number): string => `_err${k}`;
const id = (name: string): Expr => ({ k: "ident", name });
const assign = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });

class Refuse extends Error {
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason, detail: string) {
    super(detail);
    this.reason = reason;
  }
}
const refuse = (reason: RefusalReason, detail: string): never => {
  throw new Refuse(reason, detail);
};

function target(s: Stmt): { name: string; value: Expr } | null {
  if (s.k === "init") return { name: s.name, value: s.value };
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") return { name: s.expr.target.name, value: s.expr.value };
  return null;
}

/** Every identifier read anywhere under a node (statements included; nested
 *  functions too, which only over-approximates). */
function deepSome(x: unknown, f: (e: Expr) => boolean): boolean {
  if (Array.isArray(x)) return x.some((y) => deepSome(y, f));
  if (x === null || typeof x !== "object") return false;
  if ("k" in x && f(x as Expr)) return true;
  return Object.values(x).some((y) => deepSome(y, f));
}
const readsName = (x: unknown, n: string): boolean => deepSome(x, (e) => e.k === "ident" && e.name === n);
const countName = (x: unknown, n: string): number => {
  if (Array.isArray(x)) return x.reduce((a: number, y) => a + countName(y, n), 0);
  if (x === null || typeof x !== "object") return 0;
  const self = "k" in x && (x as Expr).k === "ident" && (x as unknown as { name: string }).name === n ? 1 : 0;
  return self + Object.values(x).reduce((a: number, y) => a + countName(y, n), 0);
};
/** Expression-level reads (stops at nested functions, which have their own
 *  registers and frame). */
function exprSome(e: Expr, f: (e: Expr) => boolean): boolean {
  return f(e) || exprChildren(e).some((c) => exprSome(c, f));
}

class Ctx {
  readonly roles: ReadonlySet<string>;
  readonly locals: ReadonlySet<string>;
  readonly actionParam: string | null;
  readonly valueParam: string | null;
  readonly handler: string | null;
  readonly thrown: string | null;
  /** docs/design-async-recovery.md section 7 (AR-L7): handler slots are
   *  rebuilt as try/catch, valid only under the spawnAsync driver. */
  readonly asyncHandlers: boolean;
  constructor(g: ArmGraph, asyncHandlers = false) {
    this.handler = g.slots.handler;
    this.thrown = g.slots.thrown;
    this.asyncHandlers = asyncHandlers;
    this.roles = new Set([g.slots.status, g.slots.index, g.slots.handler, g.slots.thrown].filter((x): x is string => x !== null));
    this.actionParam = g.body.params[0]?.name ?? null;
    this.valueParam = g.body.params[1]?.name ?? null;
    const locals = new Set<string>(g.body.params.map((p) => p.name));
    for (const s of g.body.body) {
      if (s.k === "decl") s.names.forEach((n) => locals.add(n));
      if (s.k === "init") locals.add(s.name);
    }
    this.locals = locals;
  }
  isReg(n: string): boolean {
    return isRegisterName(n) || n === "__exc" || this.locals.has(n);
  }
}

const pure = (e: Expr): boolean => e.k === "lit" || e.k === "ident";
/** No side effect and no observable identity until read: a pure operand or
 *  an object literal of them (the protocol's iterator-result objects). */
const effectFree = (e: Expr): boolean =>
  pure(e) || (e.k === "object" && e.props.every((p) => !("k" in p) && !p.computed && effectFree(p.value)));

/** One arm's next paths as a decision tree (section 3.3 (a)). The paths
 *  share their full traces (`pre` then `trace`, the same statement objects)
 *  up to the position `at` of their first differing condition; a node holds
 *  the statements from its own start to that fork (or to the exit). */
interface RawNode {
  readonly at: number;
  readonly stmts: readonly Stmt[];
  readonly fork: { readonly test: Expr; readonly yes: RawNode; readonly no: RawNode } | null;
  readonly path: ArmPath | null;
  readonly exitExpr: Expr | null;
}

const fullOf = (p: ArmPath): readonly Stmt[] => [...p.pre, ...p.trace];

function rawTree(paths: readonly ArmPath[], d: number, from: number, userThrow: boolean, cx: Ctx): RawNode {
  const p0 = paths[0]!;
  const f0 = fullOf(p0);
  if (paths.length === 1 && p0.conds.length === d) {
    const ex = p0.exit;
    let end = f0.length;
    let exitExpr: Expr | null = ex.k === "suspend" || ex.k === "complete" ? ex.value : ex.k === "throw" ? ex.arg : null;
    if ((ex.k === "throw" || (ex.k === "redispatch" && cx.asyncHandlers)) && userThrow) {
      // Section 3.3 (b): the thrown value is the operand of the FIRST throw
      // (the emitted catch/landing rethrows it). Everything the path ran
      // after that throw is the landing: register copies only (plus the
      // untraced `__exc` and role-slot writes), so it is dropped whole.
      if (!ex.origin || ex.origin.at < from) return refuse("protocol-shape", "a thrown value whose first throw is not on the path");
      end = ex.origin!.at;
      exitExpr = ex.origin!.arg;
      for (const s of f0.slice(end)) {
        const t = target(s);
        if (!t || !cx.isReg(t.name) || !pure(t.value)) refuse("protocol-shape", "a non-copy statement between a user throw and the landing's rethrow");
      }
    }
    return { at: from, stmts: f0.slice(from, end), fork: null, path: p0, exitExpr };
  }
  const c0 = p0.conds[d];
  if (!c0) return refuse("not-straight-line", "two paths of one arm with the same conditions");
  if (c0.multi) refuse("not-straight-line", "a switch fork in a resume arm");
  for (const p of paths) {
    const c = p.conds[d];
    if (!c || c.test !== c0.test || c.at !== c0.at || c.multi) refuse("not-straight-line", "the paths of an arm fork at different points");
    const f = fullOf(p);
    for (let i = from; i < c0.at; i++) if (f[i] !== f0[i]) refuse("protocol-shape", "two paths differ before their fork");
  }
  const yes = paths.filter((p) => p.conds[d]!.taken);
  const no = paths.filter((p) => !p.conds[d]!.taken);
  if (yes.length === 0 || no.length === 0) refuse("protocol-shape", "a recorded fork with one side");
  return {
    at: from,
    stmts: f0.slice(from, c0.at),
    fork: { test: c0.test, yes: rawTree(yes, d + 1, c0.at, userThrow, cx), no: rawTree(no, d + 1, c0.at, userThrow, cx) },
    path: null,
    exitExpr: null,
  };
}

/** `n` read in `rest` before a plain redefinition: true/false, or null when
 *  `rest` neither reads nor redefines it. */
function liveList(rest: readonly Stmt[], n: string): boolean | null {
  for (const s of rest) {
    if (readsName(s, n)) {
      const t = target(s);
      return !(t && t.name === n && !readsName(t.value, n));
    }
  }
  return null;
}

interface CNode {
  stmts: Stmt[];
  readonly fork: { readonly test: Expr; readonly yes: CNode; readonly no: CNode } | null;
  exit: Expr | null;
  readonly path: ArmPath | null;
}

/** Liveness over a tree (raw or cleaned): read on ANY continuation. */
function liveTree(n: { stmts: readonly Stmt[]; fork: { test: Expr; yes: unknown; no: unknown } | null; exit?: Expr | null; exitExpr?: Expr | null }, from: number, name: string): boolean {
  const r = liveList(n.stmts.slice(from), name);
  if (r !== null) return r;
  if (n.fork) return readsName(n.fork.test, name) || liveTree(n.fork.yes as typeof n, 0, name) || liveTree(n.fork.no as typeof n, 0, name);
  const e = n.exit !== undefined ? n.exit : n.exitExpr;
  return e != null && readsName(e, name);
}

/** Split one arm tree into kept user statements and substituted exits
 *  (section 3.2 (a), per tree: the copy map flows from a node into both
 *  children, liveness is the union over the continuations). */
function cleanTree(raw: RawNode, cx: Ctx, preLen: number, map0?: Map<string, Expr>, caught: string | null = null): CNode {
  const map = map0 ?? new Map<string, Expr>();
  if (!map0) {
    if (cx.actionParam) map.set(cx.actionParam, id(ACTION));
    if (cx.valueParam) map.set(cx.valueParam, id(SENT));
    // A handler state's arm: the thrown slot holds the caught exception
    // (written by the landing that re-dispatched here; any later landing
    // ends the arm), i.e. the catch binding.
    if (caught !== null && cx.thrown !== null) map.set(cx.thrown, id(caught));
  }
  const all = raw.stmts;
  const out: Stmt[] = [];
  const subst = (e: Expr): Expr => {
    if (e.k === "ident") return map.get(e.name) ?? e;
    if (e.k === "member" && e.obj.k === "argumentsObject" && e.computed && e.prop.k === "lit") {
      if (e.prop.text === "0") return id(ACTION);
      if (e.prop.text === "1") return id(SENT);
    }
    return mapExprChildren(e, subst);
  };
  const liveAfter = (n: string, i: number): boolean => liveTree(raw, i + 1, n);
  const invalidate = (i: number, hit: (e: Expr) => boolean): void => {
    for (const [n, e] of [...map]) {
      if (!hit(e)) continue;
      map.delete(n);
      if (liveAfter(n, i)) out.push(assign(n, e));
    }
  };
  const nonLocal = (e: Expr): boolean => exprSome(e, (x) => x.k === "ident" && x.name !== SENT && x.name !== ACTION && x.name !== caught && !cx.isReg(x.name));
  const writesRegInside = (e: Expr): boolean => exprSome(e, (x) => x.k === "assign" && x.target.k === "ident" && cx.isReg(x.target.name));
  all.forEach((s, i) => {
    const t = target(s);
    const inPre = raw.at + i < preLen;
    if (t && inPre && !(cx.isReg(t.name) && pure(subst(t.value)))) refuse("protocol-shape", "a non-copy statement before the dispatch");
    if (inPre && !t) refuse("protocol-shape", "a non-copy statement before the dispatch");
    if (t && cx.asyncHandlers && t.name === cx.handler) {
      // A try boundary. It changes no value, but a sunk copy that reads a
      // non-register name (a global read can throw ReferenceError, review
      // F1) must be written out on the side of the boundary where it ran:
      // materialise those first. Registers, the sent value, the action and
      // the catch binding cannot throw and stay sunk.
      const v = subst(t.value);
      if (v.k !== "lit" || !/^\d+$/.test(v.text)) refuse("handler-ambiguous", "a non-constant handler write");
      invalidate(i, nonLocal);
      out.push(marker(Number((v as { text: string }).text)));
      return;
    }
    if (t) {
      const v = subst(t.value);
      if (writesRegInside(t.value)) refuse("not-straight-line", "a register written inside an expression");
      invalidate(i, (e) => readsName(e, t.name));
      if (cx.isReg(t.name) && pure(v)) {
        map.set(t.name, v);
        return;
      }
      if (!effectFree(v)) invalidate(i, nonLocal);
      map.delete(t.name);
      out.push(assign(t.name, v));
      return;
    }
    if (s.k === "expr") {
      if (writesRegInside(s.expr)) refuse("not-straight-line", "a register written inside an expression");
      const e = subst(s.expr);
      invalidate(i, nonLocal);
      out.push({ ...s, expr: e });
      return;
    }
    // A compound statement (a source loop traced whole): materialise every
    // register it or the rest of the path reads, then keep it verbatim.
    if (cx.actionParam && readsName(s, cx.actionParam)) refuse("protocol-shape", "the action read by user code");
    if (cx.valueParam && readsName(s, cx.valueParam)) refuse("not-straight-line", "the value parameter read inside a compound statement");
    if (deepSome(s, (e) => e.k === "argumentsObject")) refuse("frame-escape", "arguments read by user code");
    for (const [n, e] of [...map]) {
      map.delete(n);
      if (readsName(s, n) || liveAfter(n, i)) out.push(assign(n, e));
    }
    out.push(s);
  });
  if (raw.fork) {
    // The fork's test runs after the node's statements: substituted like an
    // expression statement (its reads see the operands; an impure test
    // first materialises what it could change).
    if (writesRegInside(raw.fork.test)) refuse("not-straight-line", "a register written inside a fork test");
    const test = subst(raw.fork.test);
    if (!effectFree(test)) invalidate(all.length - 1, nonLocal);
    return {
      stmts: out,
      fork: { test, yes: cleanTree(raw.fork.yes, cx, preLen, new Map(map), caught), no: cleanTree(raw.fork.no, cx, preLen, new Map(map), caught) },
      exit: null,
      path: null,
    };
  }
  return { stmts: out, fork: null, exit: raw.exitExpr === null ? null : subst(raw.exitExpr), path: raw.path };
}

/** Dead effect-free register writes (the result objects) go; a register
 *  computed by a leaf's last kept statement folds into its exit. */
function tidy(n: CNode, cx: Ctx): void {
  if (n.fork) {
    tidy(n.fork.yes, cx);
    tidy(n.fork.no, cx);
  }
  for (let i = n.stmts.length - 1; i >= 0; i--) {
    const t = target(n.stmts[i]!);
    if (t && cx.isReg(t.name) && !liveTree(n, i + 1, t.name)) {
      // A dead register write: dropped when effect-free, else its value is
      // kept as an expression statement (`r = print(x)` -> `print(x)`).
      if (effectFree(t.value)) n.stmts.splice(i, 1);
      else n.stmts[i] = { k: "expr", expr: t.value };
    }
  }
  if (n.fork) return;
  const last = n.stmts[n.stmts.length - 1];
  const lt = last ? target(last) : null;
  if (n.exit?.k === "ident" && lt && lt.name === n.exit.name && cx.isReg(lt.name)) {
    n.stmts.pop();
    n.exit = lt.value;
  }
}

function checkUser(n: CNode, cx: Ctx): void {
  const xs: Stmt[] = [...n.stmts];
  if (n.exit) xs.push({ k: "expr", expr: n.exit });
  if (n.fork) xs.push({ k: "expr", expr: n.fork.test });
  for (const x of xs) {
    if (readsName(x, ACTION)) refuse("protocol-shape", "the action read by user code");
    for (const r of cx.roles) if (readsName(x, r)) refuse("role-slot-escape", `${r} read by user code`);
    if (x.k === "expr" && exprSome(x.expr, (e) => e.k === "this" || e.k === "argumentsObject")) refuse("frame-escape", "this/arguments of the body frame read by user code");
  }
  if (n.fork) {
    checkUser(n.fork.yes, cx);
    checkUser(n.fork.no, cx);
  }
}

function cleanPaths(paths: readonly ArmPath[], cx: Ctx, userThrow: boolean, caught: string | null = null): CNode {
  const preLen = paths[0]!.pre.length;
  if (paths.some((p) => p.pre.length !== preLen)) refuse("protocol-shape", "paths of one arm with different dispatch prologues");
  const t = cleanTree(rawTree(paths, 0, 0, userThrow, cx), cx, preLen, undefined, caught);
  tidy(t, cx);
  checkUser(t, cx);
  return t;
}

/** Step 4 (sections 3.2-3.3): the `function*` body, or a refusal (the
 *  section 1 floor stays). */
export function rebuildLowered(g: ArmGraph, opts?: { readonly asyncHandlers?: boolean }): Stmt[] | GenRefusal {
  try {
    return rebuild(g, opts?.asyncHandlers === true);
  } catch (e) {
    if (e instanceof Refuse) return { refused: e.reason, detail: e.message };
    throw e;
  }
}
/** The section 3.2 entry point, kept: it now covers section 3.3 too. */
export const rebuildStraightLine = rebuildLowered;

/** Where a transfer to a state already being emitted goes (section 3.3):
 *  `continue` to a loop header, `break` to a loop's exit state, or `fall`
 *  off a fork tree to the join state emitted right after it. Each carries
 *  the temp holding the pending yield operand. `depth` is the loop nesting
 *  the stop belongs to; `label` is used only from deeper loops. */
interface Stop {
  readonly kind: "continue" | "break" | "fall";
  readonly label: string;
  readonly temp: string;
  readonly depth: number;
  used: boolean;
}
/** A structured list and, for the top of a catch body, the boundary it
 *  left an enclosing try by (with the statements after it). */
interface Structured {
  readonly out: Stmt[];
  readonly escape: { readonly to: number; readonly rest: readonly Stmt[] } | null;
}
interface ECtx {
  readonly stops: ReadonlyMap<number, Stop>;
  readonly depth: number;
}

function rebuild(g: ArmGraph, asyncHandlers: boolean): Stmt[] {
  const handlers = g.slots.handler !== null || g.slots.thrown !== null;
  if (handlers && !(asyncHandlers && g.slots.handler !== null)) refuse("not-straight-line", "a handler slot: a source try around a yield (step 3)");
  const cx = new Ctx(g, handlers);
  // Handler mode (docs/design-async-recovery.md section 7): handler value ->
  // dispatch state, from the landing run (analyse) and every re-dispatch
  // exit of the next/throw actions (.return() is never called by
  // spawnAsync); they must agree.
  const hstate = new Map<number, number>(g.landing ?? []);
  if (handlers) {
    for (const arm of g.arms.values()) {
      for (const p of [...arm.paths.next, ...arm.paths.throw]) {
        if (p.exit.k !== "redispatch") continue;
        const h = p.exit.handler;
        if (typeof h !== "number" || h === 0) refuse("handler-ambiguous", `state ${arm.state}: a re-dispatch with handler ${String(h)}`);
        const prev = hstate.get(h as number);
        if (prev !== undefined && prev !== p.exit.to) refuse("handler-ambiguous", `handler ${String(h)} lands in states ${prev} and ${p.exit.to}`);
        hstate.set(h as number, p.exit.to);
      }
    }
  }
  const handlerStates = new Set(hstate.values());
  /** Handler value -> the value its handler state restores first (the
   *  enclosing try's, 0 = none): the try nesting. */
  const parent = new Map<number, number>();
  const arms = new Map<number, CNode>();
  const succ = new Map<number, number[]>();
  // Clean every reachable arm once, checking its S5 branches (C2); in
  // handler mode every landing state too.
  const todo = [0, ...handlerStates];
  while (todo.length > 0) {
    const k = todo.pop()!;
    if (arms.has(k)) continue;
    const arm = g.arms.get(k);
    if (!arm) return refuse("protocol-shape", `no arm ${k}`);
    const isHandler = handlers && !arm.prologue;
    if (!arm.prologue && !isHandler) refuse("not-straight-line", `state ${k} is a handler state`);
    if (isHandler && !handlerStates.has(k)) refuse("handler-ambiguous", `state ${k}: a handler state no landing reaches`);
    if (!isHandler) checkPrologue(arm.paths.throw, arm.paths.return, k, cx, handlers ? { entry: arm.entryHandler ?? 0, hstate } : null);
    if (!handlers) for (const p of arm.paths.next) if (p.exit.k === "redispatch") refuse("not-straight-line", `state ${k}: next path re-dispatches`);
    const t = cleanPaths(arm.paths.next, cx, true, isHandler ? catchName(k) : null);
    arms.set(k, t);
    if (isHandler) {
      // The catch body starts by restoring the enclosing handler value;
      // only copies that cannot throw may run before it (they ran with this
      // handler still active; in the catch they run outside it).
      const i = t.stmts.findIndex((x) => markerValue(x) !== null);
      if (i < 0) refuse("handler-ambiguous", `state ${k}: a handler state that does not leave its try first`);
      for (const x of t.stmts.slice(0, i)) {
        const tx = target(x);
        if (!tx || !pure(tx.value)) refuse("handler-ambiguous", `state ${k}: code before the handler state leaves its try`);
      }
      for (const [v, st] of hstate) if (st === k) parent.set(v, markerValue(t.stmts[i]!)!);
    }
    const ts = [...new Set(arm.paths.next.flatMap((p) => (p.exit.k === "suspend" ? [p.exit.to] : [])))];
    succ.set(k, ts);
    todo.push(...ts);
  }
  /** States reachable from `from` (inclusive) without entering `avoid`. */
  const reach = (from: readonly number[], avoid: ReadonlyMap<number, unknown>): Set<number> => {
    const seen = new Set<number>();
    const st = from.filter((x) => !avoid.has(x));
    while (st.length > 0) {
      const x = st.pop()!;
      if (seen.has(x)) continue;
      seen.add(x);
      for (const y of succ.get(x) ?? []) if (!avoid.has(y)) st.push(y);
    }
    return seen;
  };
  /** The join of several continuations: the first state (breadth-first
   *  from the first target) every target reaches. null: they never meet
   *  (each continuation then ends on its own, or is emitted twice). */
  const joinOf = (targets: readonly number[], avoid: ReadonlyMap<number, unknown>): number | null => {
    const sets = targets.map((t) => reach([t], avoid));
    const q = [targets[0]!];
    const seen = new Set<number>();
    while (q.length > 0) {
      const x = q.shift()!;
      if (seen.has(x) || avoid.has(x)) continue;
      seen.add(x);
      if (sets.every((s) => s.has(x))) return x;
      q.push(...(succ.get(x) ?? []));
    }
    return null;
  };
  const leaves = (n: CNode): CNode[] => (n.fork ? [...leaves(n.fork.yes), ...leaves(n.fork.no)] : [n]);

  const declared = new Set<string>();
  const temps = new Map<string, Stmt[]>();
  let budget = 8 * arms.size + 16;
  let labels = 0;

  const transfer = (j: number, value: Expr, e: ECtx): Stmt[] => {
    const stop = e.stops.get(j);
    if (!stop) return emitState(j, value, e);
    const a = assign(stop.temp, value);
    temps.get(stop.temp)!.push(a);
    if (stop.kind === "fall" && stop.depth === e.depth) return [a];
    const deeper = stop.depth !== e.depth;
    if (deeper) stop.used = true;
    const label = deeper ? stop.label : null;
    return [a, stop.kind === "continue" ? { k: "continue", label } : { k: "break", label }];
  };
  const newTemp = (name: string): string => {
    let t = name;
    for (let n = 2; temps.has(t); n++) t = `${name}_${n}`;
    temps.set(t, []);
    declared.add(t);
    return t;
  };

  const emitState = (k: number, pending: Expr | null, e: ECtx): Stmt[] => {
    if (--budget < 0) refuse("path-limit", "the rebuilt body duplicates too many arms");
    // Section 3.3 (c): a header is a state that reaches itself along
    // suspension edges without passing a stop.
    const isHeader = reach(succ.get(k) ?? [], e.stops).has(k);
    if (isHeader && cx.asyncHandlers) refuse("loop-shape", `state ${k}: a loop in a body with a handler slot`);
    if (!isHeader) return emitArm(k, pending, e);
    if (pending === null) return refuse("loop-shape", "a back edge to the start state");
    const loopStates = new Set([...reach(succ.get(k) ?? [], e.stops)].filter((s) => s === k || reach(succ.get(s) ?? [], e.stops).has(k)));
    loopStates.add(k);
    const exits = [...new Set([...loopStates].flatMap((s) => succ.get(s) ?? []))].filter((t) => !loopStates.has(t) && !e.stops.has(t));
    const label = `S${k}_${labels++}`;
    const head: Stop = { kind: "continue", label, temp: newTemp(`__y${k}`), depth: e.depth + 1, used: false };
    const stops = new Map(e.stops);
    stops.set(k, head);
    // The loop's exit state: the join of its exits. Other exits are emitted
    // inline inside the loop body (they end, or break to the exit state).
    const exitState = exits.length === 0 ? null : joinOf(exits, stops);
    let brk: Stop | null = null;
    if (exitState !== null) {
      brk = { kind: "break", label, temp: newTemp(`__y${exitState}`), depth: e.depth + 1, used: false };
      stops.set(exitState, brk);
    }
    const first = assign(head.temp, pending);
    temps.get(head.temp)!.push(first);
    const body = emitArm(k, id(head.temp), { stops, depth: e.depth + 1 });
    const out: Stmt[] = [first, { k: "while", label: head.used || brk?.used ? label : null, body }];
    if (exitState !== null) out.push(...emitState(exitState, id(brk!.temp), e));
    return out;
  };

  const emitArm = (k: number, pending: Expr | null, e: ECtx): Stmt[] => {
    const tree = arms.get(k)!;
    // Section 3.3 (a): leaves suspending to several (non-stop) states, or
    // several leaves to one state, rejoin at their join state.
    const ls = leaves(tree);
    const targets = ls.flatMap((l) => (l.path!.exit.k === "suspend" && !e.stops.has(l.path!.exit.to) ? [l.path!.exit.to] : []));
    const join = targets.length >= 2 ? joinOf([...new Set(targets)], e.stops) : null;
    let inner = e;
    let fall: Stop | null = null;
    if (join !== null) {
      fall = { kind: "fall", label: `J${join}_${labels++}`, temp: newTemp(`__y${join}`), depth: e.depth, used: false };
      const stops = new Map(e.stops);
      stops.set(join, fall);
      inner = { stops, depth: e.depth };
    }
    // The sent value: bound by the yield that resumes this arm.
    const uses = countName(tree, SENT);
    let sentName: string | null = null;
    const prefix: Stmt[] = [];
    let firstDropped = false;
    if (pending === null) {
      if (uses > 0) refuse("protocol-shape", "the start arm reads the sent value");
    } else {
      const y: Expr = { k: "yield", arg: pending, delegate: false };
      const first = tree.stmts[0] ? target(tree.stmts[0]) : null;
      if (uses === 0) prefix.push({ k: "expr", expr: y });
      else if (uses === 1 && first && first.value.k === "ident" && first.value.name === SENT) {
        prefix.push(assign(first.name, y));
        firstDropped = true;
      } else {
        sentName = `__sent${k}`;
        declared.add(sentName);
        prefix.push(assign(sentName, y));
      }
    }
    const fill = (x: Expr): Expr => (x.k === "ident" && x.name === SENT ? id(sentName!) : mapExprChildren(x, fill));
    const fillS = (s: Stmt): Stmt => (sentName === null ? s : s.k === "expr" ? { ...s, expr: fill(s.expr) } : s);
    const emitNode = (n: CNode, top: boolean): Stmt[] => {
      const out = (top && firstDropped ? n.stmts.slice(1) : n.stmts).map(fillS);
      if (n.fork) {
        const then = emitNode(n.fork.yes, false);
        const els = emitNode(n.fork.no, false);
        // A fork inside one arm that rejoins inside it (a source `?:` or
        // if/else with no yield) comes back as two copies of the rest of the
        // arm: hoist the structurally equal tail after the `if` (the same
        // text runs, in the same order, on both sides).
        let m = 0;
        while (m < then.length && m < els.length && JSON.stringify(then[then.length - 1 - m]) === JSON.stringify(els[els.length - 1 - m])) m++;
        const test = sentName === null ? n.fork.test : fill(n.fork.test);
        out.push({ k: "if", test, then: then.slice(0, then.length - m), else: els.slice(0, els.length - m) }, ...then.slice(then.length - m));
        return out;
      }
      const ex = n.path!.exit;
      const v = n.exit === null ? null : sentName === null ? n.exit : fill(n.exit);
      if (ex.k === "suspend") out.push(...transfer(ex.to, v!, inner));
      else if (ex.k === "complete") out.push({ k: "return", arg: v!.k === "lit" && v!.text === "undefined" ? null : v });
      else if (ex.k === "throw" || (ex.k === "redispatch" && cx.asyncHandlers)) out.push({ k: "throw", arg: v! });
      else refuse("not-straight-line", `state ${k}: next path ends in ${ex.k}`);
      return out;
    };
    let body = [...prefix, ...emitNode(tree, true)];
    if (fall !== null) {
      if (fall.used) body = [{ k: "labeled", label: fall.label, body }];
      body.push(...emitState(join!, id(fall.temp), e));
    }
    return body;
  };

  /** Handler values from `v` out to 0 (`v` first). */
  const ancestors = (v: number): number[] => {
    const out = [v];
    while (out[out.length - 1] !== 0) {
      const p = parent.get(out[out.length - 1]!);
      if (p === undefined) return refuse("handler-ambiguous", `handler value ${out[out.length - 1]} with no handler state`);
      if (out.includes(p) || out.length > 64) refuse("handler-ambiguous", "a cyclic try nesting");
      out.push(p);
    }
    return out;
  };
  const terminates = (s: Stmt | undefined): boolean =>
    s !== undefined &&
    (s.k === "return" || s.k === "throw" || (s.k === "if" && terminates(s.then[s.then.length - 1]) && terminates(s.else[s.else.length - 1])) || (s.k === "try" && terminates(s.block[s.block.length - 1]) && terminates(s.handler[s.handler.length - 1])));
  const js = (x: unknown): string => JSON.stringify(x);
  /** The catch body of handler value v: its handler state, emitted alone
   *  (it is entered only by the landing), minus the leading boundary. */
  const catchBody = (v: number): Structured => {
    const body = emitState(hstate.get(v)!, null, { stops: new Map(), depth: 0 });
    const i = body.findIndex((x) => markerValue(x) !== null);
    if (i < 0) refuse("handler-ambiguous", `handler value ${v}: its catch body does not leave the try`);
    return structureList([...body.slice(0, i), ...body.slice(i + 1)], parent.get(v)!, true);
  };
  interface Frame {
    readonly v: number;
    readonly out: Stmt[];
    /** A catch body that left this frame's try (and possibly outer ones)
     *  early: `rest` must be exactly what runs after the try it escapes to. */
    readonly pending: { readonly to: number; readonly rest: readonly Stmt[]; readonly at: number }[];
  }
  /** Section 7: the boundaries of one statement list become try statements.
   *  `start` is the handler value in force on entry; a try still open at the
   *  end closes only after a statement that ends the list (return/throw).
   *  A boundary that leaves a try opened outside the list refuses, except at
   *  the top of a catch body (`catchTop`): a catch that falls out of an
   *  enclosing try too (a catch inside try/finally). Its rest is returned as
   *  the escape; the caller proves it is the code after that try. */
  const structureList = (list: readonly Stmt[], start: number, catchTop = false): Structured => {
    const frames: Frame[] = [{ v: start, out: [], pending: [] }];
    const top = (): Frame => frames[frames.length - 1]!;
    /** Frame f ends: an escape aimed at f's value must be followed by
     *  exactly its rest; one aimed further out needs nothing after it here. */
    const settle = (f: Frame): Frame["pending"] => {
      const up: Frame["pending"] = [];
      for (const p of f.pending) {
        if (p.to === f.v) {
          if (js(f.out.slice(p.at)) !== js(structureList(p.rest, p.to).out)) refuse("handler-ambiguous", "a catch that leaves its try/finally into different code");
        } else {
          if (f.out.length !== p.at) refuse("handler-ambiguous", "a catch that leaves its try past other code");
          up.push(p);
        }
      }
      return up;
    };
    const close = (): void => {
      const f = frames.pop()!;
      const up = settle(f);
      const c = catchBody(f.v);
      const t = top();
      t.out.push({ k: "try", block: f.out, param: catchName(hstate.get(f.v)!), handler: c.out });
      for (const p of up) t.pending.push({ ...p, at: t.out.length });
      if (c.escape) t.pending.push({ ...c.escape, at: t.out.length });
    };
    // `if (c) {T; return} else {E}` is `if (c) {T; return} E`: a boundary in
    // E then sits in this list (a source `if (c) throw` inside a try).
    const flat: Stmt[] = [];
    const push = (s: Stmt): void => {
      if (s.k === "if" && s.else.length > 0 && terminates(s.then[s.then.length - 1])) {
        flat.push({ ...s, else: [] });
        s.else.forEach(push);
      } else flat.push(s);
    };
    list.forEach(push);
    let escape: Structured["escape"] = null;
    scan: for (let idx = 0; idx < flat.length; idx++) {
      const s = flat[idx]!;
      const m = markerValue(s);
      if (m === null) {
        top().out.push(nested(s, top().v));
        continue;
      }
      const anc = ancestors(m);
      while (!anc.includes(top().v)) {
        if (frames.length === 1) {
          if (!catchTop || !ancestors(start).includes(m)) refuse("handler-ambiguous", "a try left outside the block that entered it");
          escape = { to: m, rest: flat.slice(idx + 1) };
          break scan;
        }
        close();
      }
      for (const v of anc.slice(0, anc.indexOf(top().v)).reverse()) {
        if (!hstate.has(v)) refuse("handler-ambiguous", `handler value ${v} that no landing maps`);
        frames.push({ v, out: [], pending: [] });
      }
    }
    if (frames.length > 1) {
      if (escape !== null || !terminates(top().out[top().out.length - 1])) refuse("handler-ambiguous", "a try that neither closes nor ends the block");
      while (frames.length > 1) close();
    }
    if (settle(frames[0]!).length > 0) refuse("handler-ambiguous", "a catch that leaves a try outside its block");
    return { out: frames[0]!.out, escape };
  };
  const nested = (s: Stmt, cur: number): Stmt => {
    if (s.k === "if") return { ...s, then: structureList(s.then, cur).out, else: structureList(s.else, cur).out };
    if (s.k === "labeled") return { ...s, body: structureList(s.body, cur).out };
    if (deepSome(s, (e) => e.k === "ident" && e.name === HMARK)) refuse("handler-ambiguous", "a try boundary inside a compound statement");
    return s;
  };

  let out = emitState(0, null, { stops: new Map(), depth: 0 });
  if (cx.asyncHandlers) out = structureList(out, 0).out;
  // A temp whose every assignment is the same operand is that operand: each
  // assignment is followed by its yield with nothing evaluated in between
  // (a continue/break/fall lands on the yield), so the yield reads it there.
  const drop = new Set<Stmt>();
  const inline = new Map<string, Expr>();
  for (const [t, as] of temps) {
    const vals = as.map((a) => JSON.stringify(target(a)!.value));
    if (vals.length > 0 && vals.every((v) => v === vals[0])) {
      as.forEach((a) => drop.add(a));
      inline.set(t, target(as[0]!)!.value);
      declared.delete(t);
    }
  }
  const sub = (x: Expr): Expr => (x.k === "ident" && inline.has(x.name) ? inline.get(x.name)! : mapExprChildren(x, sub));
  const mapS = (list: readonly Stmt[]): Stmt[] =>
    list.filter((s) => !drop.has(s)).map((s): Stmt => {
      if (s.k === "expr") return { ...s, expr: sub(s.expr) };
      if (s.k === "if") return { ...s, then: mapS(s.then), else: mapS(s.else) };
      if (s.k === "while") return { ...s, body: mapS(s.body) };
      if (s.k === "labeled") return { ...s, body: mapS(s.body) };
      if (s.k === "try") return { ...s, block: mapS(s.block), handler: mapS(s.handler), ...(s.finalizer ? { finalizer: mapS(s.finalizer) } : {}) };
      return s;
    });
  out = mapS(out);
  if (cx.asyncHandlers) {
    out = tidyTries(out);
    if (deepSome(out, (e) => e.k === "ident" && e.name === HMARK)) refuse("handler-ambiguous", "a try boundary left over");
  }
  const regs = new Set<string>(declared);
  deepSome(out, (e) => {
    if (e.k === "ident" && cx.isReg(e.name)) regs.add(e.name);
    return false;
  });
  return regs.size > 0 ? [{ k: "decl", kind: "let", names: [...regs] }, ...out] : out;
}

/** Readability over the structured tries, each step exact:
 *  * `try {A} catch (e) {F; throw e} F; R` with `e` unread in F and no
 *    return/break/continue in A or F is `try {A} finally {F} R` (the normal
 *    path runs F once after A; an exception runs F and rethrows it);
 *  * a catch body ending with the statements that follow the try sheds that
 *    tail: it falls through into the same statements. */
export function tidyTries(list: readonly Stmt[]): Stmt[] {
  const jumps = (x: unknown): boolean => deepSome(x, (e) => (e as { k: string }).k === "return" || (e as { k: string }).k === "break" || (e as { k: string }).k === "continue");
  const js = (x: unknown): string => JSON.stringify(x);
  const xs: Stmt[] = list.map((s): Stmt => {
    if (s.k === "if") return { ...s, then: tidyTries(s.then), else: tidyTries(s.else) };
    if (s.k === "labeled") return { ...s, body: tidyTries(s.body) };
    if (s.k === "try") return { ...s, block: tidyTries(s.block), handler: tidyTries(s.handler) };
    return s;
  });
  for (let i = xs.length - 1; i >= 0; i--) {
    const s = xs[i]!;
    if (s.k !== "try" || s.param === null || s.finalizer || s.hasCatch === false) continue;
    const rest = xs.slice(i + 1);
    const h = s.handler;
    const last = h[h.length - 1];
    const f = h.slice(0, -1);
    if (last?.k === "throw" && last.arg.k === "ident" && last.arg.name === s.param && f.length > 0 && !readsName(f, s.param) && !jumps(f) && !jumps(s.block) && js(f) === js(rest.slice(0, f.length))) {
      xs.splice(i, 1 + f.length, { k: "try", block: s.block, param: null, handler: [], hasCatch: false, finalizer: f });
      continue;
    }
    if (rest.length > 0 && rest.length <= h.length && js(h.slice(h.length - rest.length)) === js(rest)) xs[i] = { ...s, handler: h.slice(0, h.length - rest.length) };
  }
  return xs;
}

/** S5 exactness (C2): the throw branch drops to `throw <sent>`, the return
 *  branch to `return {value: <sent>, done: true}`, with no user statement.
 *  Handler mode: a resume state inside a try (entry handler h != 0) throws
 *  the sent value into h's handler state instead, and the return branch is
 *  not checked (spawnAsync never calls .return()). */
function checkPrologue(th: readonly ArmPath[], ret: readonly ArmPath[], k: number, cx: Ctx, h: { readonly entry: number; readonly hstate: ReadonlyMap<number, number> } | null = null): void {
  if (th.length !== 1 || (h === null && ret.length !== 1)) refuse("protocol-shape", `state ${k}: S5 branches fork`);
  const t = th[0]!;
  if (h !== null && h.entry !== 0) {
    const ex = t.exit;
    if (ex.k !== "redispatch" || ex.sent !== true || ex.handler !== h.entry || h.hstate.get(h.entry) !== ex.to || cleanPaths([t], cx, false).stmts.length > 0) refuse("protocol-shape", `state ${k}: S5 throw branch is not exactly a throw of the sent value into its handler`);
    return;
  }
  if (t.exit.k !== "throw" || !t.exit.sent || cleanPaths([t], cx, false).stmts.length > 0) refuse("protocol-shape", `state ${k}: S5 throw branch is not exactly a throw of the sent value`);
  if (h !== null) return;
  const r = ret[0]!;
  const rc = r.exit.k === "complete" ? cleanPaths([r], cx, false) : null;
  if (!rc || rc.stmts.length > 0 || rc.exit?.k !== "ident" || rc.exit.name !== SENT) refuse("protocol-shape", `state ${k}: S5 return branch is not exactly a return of the sent value`);
}
