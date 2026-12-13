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
  constructor(g: ArmGraph) {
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
    if (ex.k === "throw" && userThrow) {
      // Section 3.3 (b): the thrown value is the operand of the FIRST throw
      // (the emitted catch/landing rethrows it). Everything the path ran
      // after that throw is the landing: register copies only (plus the
      // untraced `__exc` and role-slot writes), so it is dropped whole.
      if (!ex.origin || ex.origin.at < from) refuse("protocol-shape", "a thrown value whose first throw is not on the path");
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
function cleanTree(raw: RawNode, cx: Ctx, preLen: number, map0?: Map<string, Expr>): CNode {
  const map = map0 ?? new Map<string, Expr>();
  if (!map0) {
    if (cx.actionParam) map.set(cx.actionParam, id(ACTION));
    if (cx.valueParam) map.set(cx.valueParam, id(SENT));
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
  const nonLocal = (e: Expr): boolean => exprSome(e, (x) => x.k === "ident" && x.name !== SENT && x.name !== ACTION && !cx.isReg(x.name));
  const writesRegInside = (e: Expr): boolean => exprSome(e, (x) => x.k === "assign" && x.target.k === "ident" && cx.isReg(x.target.name));
  all.forEach((s, i) => {
    const t = target(s);
    const inPre = raw.at + i < preLen;
    if (t && inPre && !(cx.isReg(t.name) && pure(subst(t.value)))) refuse("protocol-shape", "a non-copy statement before the dispatch");
    if (inPre && !t) refuse("protocol-shape", "a non-copy statement before the dispatch");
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
      fork: { test, yes: cleanTree(raw.fork.yes, cx, preLen, new Map(map)), no: cleanTree(raw.fork.no, cx, preLen, new Map(map)) },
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

function cleanPaths(paths: readonly ArmPath[], cx: Ctx, userThrow: boolean): CNode {
  const preLen = paths[0]!.pre.length;
  if (paths.some((p) => p.pre.length !== preLen)) refuse("protocol-shape", "paths of one arm with different dispatch prologues");
  const t = cleanTree(rawTree(paths, 0, 0, userThrow, cx), cx, preLen);
  tidy(t, cx);
  checkUser(t, cx);
  return t;
}

/** Step 4 (sections 3.2-3.3): the `function*` body, or a refusal (the
 *  section 1 floor stays). */
export function rebuildLowered(g: ArmGraph): Stmt[] | GenRefusal {
  try {
    return rebuild(g);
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
interface ECtx {
  readonly stops: ReadonlyMap<number, Stop>;
  readonly depth: number;
}

function rebuild(g: ArmGraph): Stmt[] {
  if (g.slots.handler !== null || g.slots.thrown !== null) refuse("not-straight-line", "a handler slot: a source try around a yield (step 3)");
  const cx = new Ctx(g);
  const arms = new Map<number, CNode>();
  const succ = new Map<number, number[]>();
  // Clean every reachable arm once, checking its S5 branches (C2).
  const todo = [0];
  while (todo.length > 0) {
    const k = todo.pop()!;
    if (arms.has(k)) continue;
    const arm = g.arms.get(k);
    if (!arm) return refuse("protocol-shape", `no arm ${k}`);
    if (!arm.prologue) refuse("not-straight-line", `state ${k} is a handler state`);
    checkPrologue(arm.paths.throw, arm.paths.return, k, cx);
    for (const p of arm.paths.next) if (p.exit.k === "redispatch") refuse("not-straight-line", `state ${k}: next path re-dispatches`);
    const t = cleanPaths(arm.paths.next, cx, true);
    arms.set(k, t);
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
      else if (ex.k === "throw") out.push({ k: "throw", arg: v! });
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

  let out = emitState(0, null, { stops: new Map(), depth: 0 });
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
      return s;
    });
  out = mapS(out);
  const regs = new Set<string>(declared);
  deepSome(out, (e) => {
    if (e.k === "ident" && cx.isReg(e.name)) regs.add(e.name);
    return false;
  });
  return regs.size > 0 ? [{ k: "decl", kind: "let", names: [...regs] }, ...out] : out;
}

/** S5 exactness (C2): the throw branch drops to `throw <sent>`, the return
 *  branch to `return {value: <sent>, done: true}`, with no user statement. */
function checkPrologue(th: readonly ArmPath[], ret: readonly ArmPath[], k: number, cx: Ctx): void {
  if (th.length !== 1 || ret.length !== 1) refuse("protocol-shape", `state ${k}: S5 branches fork`);
  const t = th[0]!;
  if (t.exit.k !== "throw" || !t.exit.sent || cleanPaths([t], cx, false).stmts.length > 0) refuse("protocol-shape", `state ${k}: S5 throw branch is not exactly a throw of the sent value`);
  const r = ret[0]!;
  const rc = r.exit.k === "complete" ? cleanPaths([r], cx, false) : null;
  if (!rc || rc.stmts.length > 0 || rc.exit?.k !== "ident" || rc.exit.name !== SENT) refuse("protocol-shape", `state ${k}: S5 return branch is not exactly a return of the sent value`);
}
