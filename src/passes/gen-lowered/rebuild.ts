// gen-lowered (docs/specs/passes/37-gen-lowered.md section 3.2): step 4 for
// STRAIGHT-LINE lowered generators — no handler slot (no source `try` around
// a yield), no fork in a resume arm, no back edge, no `yield*`. Pure: from
// the step-1/2 ArmGraph to the statements of the `function*` body.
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

/** `n` is read in `rest` (or the exit) before a plain redefinition. */
function liveIn(rest: readonly Stmt[], exit: Expr | null, n: string): boolean {
  for (const s of rest) {
    if (readsName(s, n)) {
      const t = target(s);
      if (!(t && t.name === n && !readsName(t.value, n))) return true;
      return false;
    }
  }
  return exit !== null && readsName(exit, n);
}

interface Cleaned {
  readonly stmts: Stmt[];
  readonly exit: Expr | null;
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

/** Split one path into its kept user statements and its substituted exit
 *  operand (section 3.2 (a)). */
function clean(p: ArmPath, cx: Ctx): Cleaned {
  const all = [...p.pre, ...p.trace];
  const ex = p.exit;
  const exitExpr = ex.k === "suspend" || ex.k === "complete" ? ex.value : ex.k === "throw" ? ex.arg : null;
  const map = new Map<string, Expr>();
  if (cx.actionParam) map.set(cx.actionParam, id(ACTION));
  if (cx.valueParam) map.set(cx.valueParam, id(SENT));
  const out: Stmt[] = [];
  const subst = (e: Expr): Expr => {
    if (e.k === "ident") return map.get(e.name) ?? e;
    if (e.k === "member" && e.obj.k === "argumentsObject" && e.computed && e.prop.k === "lit") {
      if (e.prop.text === "0") return id(ACTION);
      if (e.prop.text === "1") return id(SENT);
    }
    return mapExprChildren(e, subst);
  };
  const liveAfter = (n: string, i: number): boolean => liveIn(all.slice(i + 1), exitExpr, n);
  const invalidate = (i: number, hit: (e: Expr) => boolean): void => {
    for (const [n, e] of [...map]) {
      if (!hit(e)) continue;
      map.delete(n);
      if (liveAfter(n, i)) out.push(assign(n, e));
    }
  };
  const nonLocal = (e: Expr): boolean => exprSome(e, (x) => x.k === "ident" && x.name !== SENT && x.name !== ACTION && !cx.isReg(x.name));
  const writesRegInside = (e: Expr): boolean => exprSome(e, (x) => (x.k === "assign" && x.target.k === "ident" && cx.isReg(x.target.name)));
  all.forEach((s, i) => {
    const t = target(s);
    if (t && i < p.pre.length && !(cx.isReg(t.name) && pure(subst(t.value)))) refuse("protocol-shape", "a non-copy statement before the dispatch");
    if (i < p.pre.length && !t) refuse("protocol-shape", "a non-copy statement before the dispatch");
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
  let exit = exitExpr === null ? null : subst(exitExpr);
  // Dead effect-free register writes (the result objects) go.
  for (let i = out.length - 1; i >= 0; i--) {
    const t = target(out[i]!);
    if (t && cx.isReg(t.name) && effectFree(t.value) && !liveIn(out.slice(i + 1), exit, t.name)) out.splice(i, 1);
  }
  // Fold a register computed by the last kept statement into the exit.
  const last = out[out.length - 1];
  const lt = last ? target(last) : null;
  if (exit?.k === "ident" && lt && lt.name === exit.name && cx.isReg(lt.name)) {
    out.pop();
    exit = lt.value;
  }
  for (const x of [...out, ...(exit ? [{ k: "expr", expr: exit } as Stmt] : [])]) {
    if (readsName(x, ACTION)) refuse("protocol-shape", "the action read by user code");
    for (const r of cx.roles) if (readsName(x, r)) refuse("role-slot-escape", `${r} read by user code`);
    if (x.k === "expr" && exprSome(x.expr, (e) => e.k === "this" || e.k === "argumentsObject")) refuse("frame-escape", "this/arguments of the body frame read by user code");
  }
  return { stmts: out, exit };
}

/** Step 4 (section 3.2) for straight-line generators: the `function*` body,
 *  or a refusal (the section 1 floor stays). */
export function rebuildStraightLine(g: ArmGraph): Stmt[] | GenRefusal {
  try {
    return rebuild(g);
  } catch (e) {
    if (e instanceof Refuse) return { refused: e.reason, detail: e.message };
    throw e;
  }
}

function rebuild(g: ArmGraph): Stmt[] {
  if (g.slots.handler !== null || g.slots.thrown !== null) refuse("not-straight-line", "a handler slot: a source try around a yield (step 3)");
  const cx = new Ctx(g);
  // Back edges first (section 3.2 (d)): any cycle along suspension edges.
  const color = new Map<number, 1 | 2>();
  const dfs = (k: number): void => {
    color.set(k, 1);
    for (const p of g.arms.get(k)?.paths.next ?? []) {
      if (p.exit.k !== "suspend") continue;
      const c = color.get(p.exit.to);
      if (c === 1) refuse("loop-shape", `back edge ${k} -> ${p.exit.to}`);
      if (c === undefined) dfs(p.exit.to);
    }
    color.set(k, 2);
  };
  dfs(0);
  const out: Stmt[] = [];
  const sentNames: string[] = [];
  let pendingYield: Expr | null = null;
  let k: number | null = 0;
  while (k !== null) {
    const arm = g.arms.get(k);
    if (!arm) return refuse("protocol-shape", `no arm ${k}`);
    if (!arm.prologue) refuse("not-straight-line", `state ${k} is a handler state`);
    checkPrologue(arm.paths.throw, arm.paths.return, k, cx);
    if (arm.paths.next.length !== 1) refuse("not-straight-line", `state ${k} forks (${arm.paths.next.length} paths)`);
    const path = arm.paths.next[0]!;
    const c = clean(path, cx);
    let stmts = c.stmts;
    const uses = countName(stmts, SENT) + (c.exit ? countName(c.exit, SENT) : 0);
    if (pendingYield === null) {
      if (uses > 0) refuse("protocol-shape", "the start arm reads the sent value");
    } else {
      const y: Expr = { k: "yield", arg: pendingYield, delegate: false };
      const first = stmts[0] ? target(stmts[0]) : null;
      if (uses === 0) stmts = [{ k: "expr", expr: y }, ...stmts];
      else if (uses === 1 && first && first.value.k === "ident" && first.value.name === SENT) stmts = [assign(first.name, y), ...stmts.slice(1)];
      else {
        const name = `__sent${k}`;
        sentNames.push(name);
        stmts = [assign(name, y), ...stmts];
      }
    }
    const fill = (x: Expr): Expr => (x.k === "ident" && x.name === SENT ? id(sentNames[sentNames.length - 1]!) : mapExprChildren(x, fill));
    const fillS = (s: Stmt): Stmt => (s.k === "expr" ? { ...s, expr: fill(s.expr) } : s);
    out.push(...stmts.map(fillS));
    const ex = path.exit;
    const exitExpr = c.exit === null ? null : fill(c.exit);
    if (ex.k === "suspend") {
      pendingYield = exitExpr!;
      k = ex.to;
    } else if (ex.k === "complete") {
      out.push({ k: "return", arg: exitExpr!.k === "lit" && exitExpr!.text === "undefined" ? null : exitExpr });
      k = null;
    } else refuse("not-straight-line", `state ${k}: next path ends in ${ex.k}`);
  }
  const regs = new Set<string>(sentNames);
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
  if (t.exit.k !== "throw" || !t.exit.sent || clean(t, cx).stmts.length > 0) refuse("protocol-shape", `state ${k}: S5 throw branch is not exactly a throw of the sent value`);
  const r = ret[0]!;
  const rc = r.exit.k === "complete" ? clean(r, cx) : null;
  if (!rc || rc.stmts.length > 0 || rc.exit?.k !== "ident" || rc.exit.name !== SENT) refuse("protocol-shape", `state ${k}: S5 return branch is not exactly a return of the sent value`);
}
