// Def-use and liveness substrate for stage B (split out of ./ast-walk.ts,
// astwalk-split-1215, moved verbatim): `exceptionLiveRegisters`, `defUse` /
// `defUseWalk`, `liveOnEntry` and the store-liveness checks ./liveness.ts wraps.
// Rungs never import this file (D12a): ./ast.ts re-exports the public names.
import { workCounters } from "../util/work-counters.ts";
import type { Expr, Pattern, PatternElement, Stmt } from "../emit/ast.ts";
import { exprChildren, jsxParts, propParts } from "./ast-children.ts";
import { continuationAfter, handlerEndsAbruptly, leavesEarly, sameFrameBody, stmtLists } from "./ast-sites.ts";
import { isRegisterName, registerUses } from "./ast-uses.ts";

// ---------------------------------------------------------------------------
// def/use over `rN` registers, by pre-order statement index.
// ---------------------------------------------------------------------------


/**
 * The registers an exception edge out of `list` can carry to a read: the
 * union, over every `try` (same frame) whose `block` encloses `list`, of the
 * registers its `handler` or `finalizer` reads before redefining, plus the `finalizer` reads of
 * every `try` whose `handler` encloses it. A write to one of these inside
 * `list` is live on the exceptional path even when the normal path redefines
 * it first, so a local dead-store proof must not delete it (pcclean-1130,
 * fixture 610 `plain`). Empty when `list` is `fnBody` itself or is not
 * reachable from it. One walk per `fnBody` object (the driver's per-iteration
 * snapshot), memoised.
 */
export function exceptionLiveRegisters(fnBody: readonly Stmt[], list: readonly Stmt[]): ReadonlySet<string> {
  if (list === fnBody) return NO_REGS;
  let m = exceptionLiveMemo.get(fnBody);
  if (m === undefined) {
    workCounters.coldExceptionLive++;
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
/** Last top-level statement of `handler` leaves the frame (return/throw) and
 *  no statement in it can `break`/`continue` out first (liveness-review-1213:
 *  `catch { if (c) continue L; throw e; }` still reaches the continuation). */
const NO_REGS: ReadonlySet<string> = new Set();
const exceptionLiveMemo = new WeakMap<readonly Stmt[], Map<readonly Stmt[], ReadonlySet<string>>>();
export interface DefUse {
  readonly defs: number[];
  readonly reads: number[];
}

/** Shared walk behind `defUse` and `incrementalDefUse` (below): identical
 *  traversal, but the position assigned to each statement comes from
 *  `nextAt(s)` instead of a hardcoded counter, so a caller that needs
 *  positions to survive a splice unrenumbered (persistent keys, not plain
 *  indices) can supply its own generator without duplicating this ~120-line
 *  switch. `nextAt` is called exactly once per statement, in the same
 *  pre-order `defUse`'s doc comment describes. */
export function defUseWalk(stmts: readonly Stmt[], nextAt: (s: Stmt) => number): Map<string, DefUse> {
  const out = new Map<string, DefUse>();
  const rec = (name: string, kind: keyof DefUse, at: number): void => {
    if (!isRegisterName(name)) return;
    let e = out.get(name);
    if (e === undefined) {
      e = { defs: [], reads: [] };
      out.set(name, e);
    }
    e[kind].push(at);
  };
  const visitExpr = (e: Expr, at: number): void => {
    switch (e.k) {
      case "ident":
        rec(e.name, "reads", at);
        return;
      case "assign":
        if (e.target.k === "ident") rec(e.target.name, "defs", at);
        else visitExpr(e.target, at);
        visitExpr(e.value, at);
        return;
      case "member":
        visitExpr(e.obj, at);
        if (e.computed) visitExpr(e.prop, at);
        return;
      case "call":
      case "new":
        visitExpr(e.callee, at);
        e.args.forEach((a) => visitExpr(a, at));
        return;
      case "bin":
      case "logical":
        visitExpr(e.left, at);
        visitExpr(e.right, at);
        return;
      case "unary":
        visitExpr(e.arg, at);
        return;
      case "cond":
        visitExpr(e.test, at);
        visitExpr(e.then, at);
        visitExpr(e.else, at);
        return;
      case "array":
        e.elements.forEach((x) => visitExpr(x, at));
        return;
      case "object":
        e.props.forEach((p) => propParts(p).forEach((x) => visitExpr(x, at)));
        return;
      case "spread": // F17
        visitExpr(e.arg, at);
        return;
      case "optmember": // F18 (bench 2026-11-24: an `r?.x` read was invisible here)
        visitExpr(e.obj, at);
        if (e.computed) visitExpr(e.prop, at);
        return;
      case "optcall": // F18
        visitExpr(e.callee, at);
        for (const a of e.args) visitExpr(a, at);
        return;
      case "await": // F25-1
        visitExpr(e.arg, at);
        return;
      case "yield":
        if (e.arg !== null) visitExpr(e.arg, at);
        return;
      case "seq":
        e.exprs.forEach((x) => visitExpr(x, at));
        return;
      case "template": // F14
        e.exprs.forEach((x) => visitExpr(x, at));
        return;
      case "tagged": // F14
        visitExpr(e.tag, at);
        visitExpr(e.quasi, at);
        return;
      case "jsx": // D20
        jsxParts(e).forEach((x) => visitExpr(x, at));
        if (e.tagDisplay !== undefined) visitExpr(e.tagDisplay, at); // printed in place of the tag (walkaudit-1130)
        return;
      case "destructure": {
        // walkaudit-1130: a destructure and a class were invisible here, so
        // `expressionOnlyCheck`'s read-before-def check could not see a
        // register read by a pattern source/default or a computed class key,
        // or written by a pattern target. Source, then per element its
        // default and the binding it writes (countUses' order).
        visitExpr(e.source, at);
        const pat = (p: Pattern): void => {
          if (p.k === "pid") rec(p.name, "defs", at);
          else if (p.k === "parr") p.elements.forEach(el);
          else p.props.forEach((x) => el(x.value));
        };
        const el = (x: PatternElement): void => {
          if (x.k === "hole") return;
          if (x.k === "pel" && x.init !== undefined) visitExpr(x.init, at);
          pat(x.target);
        };
        pat(e.pattern);
        return;
      }
      default:
        exprChildren(e).forEach((x) => visitExpr(x, at)); // class: classParts; nothing for lit, this, argumentsObject, func (separate frame)
        return;
    }
  };
  const visitStmts = (list: readonly Stmt[]): void => {
    for (const s of list) {
      const at = nextAt(s);
      switch (s.k) {
        case "expr":
          visitExpr(s.expr, at);
          break;
        case "init":
          rec(s.name, "defs", at);
          visitExpr(s.value, at);
          break;
        case "if":
          visitExpr(s.test, at);
          visitStmts(s.then);
          visitStmts(s.else);
          break;
        case "while":
          if (s.test !== undefined) visitExpr(s.test, at);
          visitStmts(s.body);
          break;
        case "do-while":
          visitExpr(s.test, at);
          visitStmts(s.body);
          break;
        case "for":
          if (s.init !== null) visitExpr(s.init, at);
          visitExpr(s.test, at);
          if (s.update !== null) visitExpr(s.update, at);
          visitStmts(s.body);
          break;
        case "for-in":
        case "for-of":
          if (s.left.k === "ident") rec(s.left.name, "defs", at);
          else visitExpr(s.left, at);
          visitExpr(s.right, at);
          visitStmts(s.body);
          break;
        case "labeled":
          visitStmts(s.body);
          break;
        case "return":
          if (s.arg !== null) visitExpr(s.arg, at);
          break;
        case "throw":
          visitExpr(s.arg, at);
          break;
        case "try":
          visitStmts(s.block);
          visitStmts(s.handler);
          visitStmts(s.finalizer ?? []); // spec 30
          break;
        case "switch":
          visitExpr(s.disc, at);
          for (const c of s.cases) {
            if (c.test !== null) visitExpr(c.test, at);
            visitStmts(c.body);
          }
          break;
        case "iife":
          visitStmts(s.body);
          break;
        default:
          break; // decl, break, continue, func, directive, comment, raw
      }
    }
  };
  visitStmts(stmts);
  return out;
}

/** `rN` defs/reads only (this is expr-rebuild's register-liveness question,
 *  not a general def/use table) — indexed by the statement's own pre-order
 *  position in `stmts` (nested statements get later indices than the
 *  statement containing them, assigned before recursing into it). A nested
 *  `func`'s own registers belong to a different frame and are not counted. */
export function defUse(stmts: readonly Stmt[]): Map<string, DefUse> {
  let index = 0;
  return defUseWalk(stmts, () => index++);
}

/** #37732: the registers whose value on entry to `stmts` may be read before
 *  being *unconditionally* redefined -- the sound form of the "`reads.some(r
 *  <= firstDef)`" deadness test over `defUse`, which took the first def in
 *  pre-order, even one nested in an `if` arm (a throwing path's scratch reuse
 *  of the register, react-navigation fn#11288's `r9 = HermesInternal.concat`
 *  in an invariant's message), as a kill for every later read. Here only a
 *  plain `rN = e;` statement kills, and only while control is sure to reach
 *  it: at this level until the first statement that may leave the sequence
 *  early (a `break`/`continue` to a label it does not itself declare); a
 *  `labeled` block's own leading kills (before its own first such statement)
 *  count after it, an `if` arm's kills only for that arm's later reads.
 *  Reads in a statement are taken before its own def (`rN = rN + 1` reads).
 *  Conservative otherwise: every read inside a loop/`try`/`switch`/`iife`
 *  counts. */
export function liveOnEntry(stmts: readonly Stmt[]): ReadonlySet<string> {
  const live = new Set<string>();
  const addReads = (s: Stmt, killed: ReadonlySet<string>): void => {
    for (const [r, du] of defUse([s])) if (du.reads.length > 0 && !killed.has(r)) live.add(r);
  };
  const scan = (xs: readonly Stmt[], killedIn: ReadonlySet<string>): ReadonlySet<string> => {
    const killed = new Set(killedIn);
    const made = new Set<string>();
    let sure = true;
    for (const s of xs) {
      if (s.k === "labeled") {
        const sub = scan(s.body, killed);
        if (sure) for (const r of sub) { killed.add(r); made.add(r); }
        if (leavesEarly(s)) sure = false;
        continue;
      }
      if (s.k === "if") {
        // Each arm sees the kills before it; an arm's own kills only cover
        // its own later reads (they do not dominate the code after the if).
        addReads({ k: "expr", expr: s.test }, killed);
        scan(s.then, killed);
        scan(s.else, killed);
        if (leavesEarly(s)) sure = false;
        continue;
      }
      const xr = (e: Expr | null | undefined): void => {
        if (e !== null && e !== undefined) addReads({ k: "expr", expr: e }, killed);
      };
      // Compound statements: headers read with the kills before them; each
      // nested list scans sequentially from those kills, and its own kills
      // never dominate the code after it (a loop may run zero times).
      let compound = true;
      switch (s.k) {
        case "while":
          xr(s.test);
          scan(s.body, killed);
          break;
        case "do-while":
          scan(s.body, killed);
          xr(s.test);
          break;
        case "for":
          xr(s.init);
          xr(s.test);
          scan(s.body, killed);
          xr(s.update);
          break;
        case "for-in":
        case "for-of":
          xr(s.right);
          if (s.left.k !== "ident") xr(s.left);
          scan(s.body, s.left.k === "ident" ? new Set([...killed, s.left.name]) : killed);
          break;
        case "try":
          scan(s.block, killed);
          scan(s.handler, killed);
          scan(s.finalizer ?? [], killed);
          break;
        case "switch":
          xr(s.disc);
          for (const c of s.cases) {
            xr(c.test);
            scan(c.body, killed);
          }
          break;
        case "iife":
          scan(s.body, killed);
          break;
        default:
          compound = false;
      }
      if (compound) {
        if (leavesEarly(s)) sure = false;
        continue;
      }
      addReads(s, killed);
      if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") {
        if (sure && isRegisterName(s.expr.target.name)) { killed.add(s.expr.target.name); made.add(s.expr.target.name); }
      } else if (s.k === "break" || s.k === "continue" || leavesEarly(s)) sure = false;
    }
    return made;
  };
  scan(stmts, new Set());
  return live;
}

/** liveaudit-1130, checker side: a register that is live on entry to `after`
 *  (some read may see the value it held before the list) but was not live on
 *  entry to `before` -- a deletion or rewrite exposed a read to an older value
 *  (a deleted store was the only sure definition on some path). A rung that
 *  only deletes truly dead stores can never cause this: deleting a store that
 *  certainly reaches no read changes no read's reaching value. Null when none.
 *  Independent of each matcher's own deadness proof; incomplete (a register
 *  already conservatively live in `before` is not re-examined). */
export function newlyLiveOnEntry(before: readonly Stmt[], after: readonly Stmt[]): string | null {
  const was = liveOnEntry(before);
  for (const r of liveOnEntry(after)) if (!was.has(r)) return r;
  return null;
}

/** liveaudit-1130, checker side: the first deleted register store (statement
 *  -> register) whose register an exception edge out of its list can carry to
 *  a handler/finalizer read (`exceptionLiveRegisters`), or null. A later plain
 *  overwrite in the same `try` block does not kill it: the code between may
 *  throw first. */
export function exceptionLiveDeletion(fnBody: readonly Stmt[], deleted: ReadonlyMap<Stmt, string>): string | null {
  if (deleted.size === 0) return null;
  for (const list of stmtLists(fnBody, { sameFrame: true })) {
    for (const s of list) {
      const reg = deleted.get(s);
      if (reg !== undefined && exceptionLiveRegisters(fnBody, list).has(reg)) return reg;
    }
  }
  return null;
}

/** liveaudit2-1130: may the value `reg` holds after `list[i]` (a store of
 *  it) be read? The rest of `list`, then `continuationAfter` (a nested list's
 *  own tail is never the rest of the frame), scanned with `liveOnEntry` (only
 *  a sure top-level overwrite kills), plus the exception edge out of `list`
 *  (`exceptionLiveRegisters`). The matcher-side form of `deletedStoreLive`. */
export function storeLiveAfter(fnBody: readonly Stmt[], list: readonly Stmt[], i: number, reg: string): boolean {
  return liveAfterTail(fnBody, list, list.slice(i + 1)).has(reg);
}

/** The one copy of the all-edges liveness rule (`storeLiveAfter`, and every
 *  query of `./liveness.ts`): the names whose value just before `tail` runs
 *  (`tail` standing for the rest of `list`) may be read -- by `tail` then
 *  `continuationAfter(fnBody, list)` (`liveOnEntry`: only a sure top-level
 *  overwrite kills), or by a handler/finalizer an exception edge out of
 *  `list` reaches (`exceptionLiveRegisters`). Read-only; may share a memo. */
export function liveAfterTail(fnBody: readonly Stmt[], list: readonly Stmt[], tail: readonly Stmt[]): ReadonlySet<string> {
  const normal = liveOnEntry([...tail, ...continuationAfter(fnBody, list)]);
  const thrown = exceptionLiveRegisters(fnBody, list);
  if (thrown.size === 0) return normal;
  const out = new Set(normal);
  for (const r of thrown) out.add(r);
  return out;
}

/** liveaudit2-1130, checker side: the first deleted register store
 *  (statement -> register) of `fnBody`'s frame whose value a later read may
 *  see (`storeLiveAfter`), or null. */
export function deletedStoreLive(fnBody: readonly Stmt[], deleted: ReadonlyMap<Stmt, string>): string | null {
  if (deleted.size === 0) return null;
  for (const list of stmtLists(fnBody, { sameFrame: true })) {
    for (let i = 0; i < list.length; i++) {
      const reg = deleted.get(list[i]!);
      if (reg !== undefined && storeLiveAfter(fnBody, list, i, reg)) return reg;
    }
  }
  return null;
}

/** liveaudit-1130, checker side: a register with fewer writes in `after`
 *  than in `before` (a store was deleted or folded away) that an exception
 *  edge out of `before` can carry to a handler/finalizer read, or null. For a
 *  rung whose deleted stores must be dead on every edge, including the
 *  exceptional one a later overwrite in the same `try` block does not cover. */
export function droppedExceptionLiveWrite(fnBody: readonly Stmt[], before: readonly Stmt[], after: readonly Stmt[]): string | null {
  const live = exceptionLiveRegisters(fnBody, before);
  if (live.size === 0) return null;
  const was = registerUses(before);
  const now = registerUses(after);
  for (const r of live) if ((now.get(r)?.writes ?? 0) < (was.get(r)?.writes ?? 0)) return r;
  return null;
}
