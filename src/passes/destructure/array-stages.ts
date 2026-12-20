// destructure array matcher: stage copies, holes, sentinels and pc stores
// (moved verbatim from match.ts, slice M2 of the ast/match/lower split design).
import type { Expr, Pattern, Stmt } from "../ast.ts";
import { defUse, exceptionLiveRegisters, identUses, isRegisterName, walk } from "../ast.ts";
import type { ArrayElement, StageCopy } from "./sites.ts";
import { asIdentAssign, isDeadFrom, isIdent, isUndefLit } from "./shapes.ts";

/** Resolves the *previous* iteration's staged raw value (`prevStage`, from
 *  block `k`) now that we know whether the *current* position's own block —
 *  or, once the element scan is over, the close block — committed it via a
 *  leading `real = prevStage;` header (`resolvedHead`, from `parseElementBlock`
 *  / `parseCloseBlock`). Three-way, per BUGS.md 2026-09-02's measurement:
 *  a header match means a real target bound later (staged-commit, §2.1(b));
 *  no header match but `prevStage` is read again before being redefined
 *  means the direct-commit style (§2.1(a)) — the raw register itself *is*
 *  the real target (`firstTwo`'s `p`/`q`); no header match and `prevStage`
 *  is provably dead (`isDeadFrom`) means the position was elided (§2.3, a
 *  hole) — a defaulted element can never be a hole (there is nothing to
 *  default a discarded position to), so that combination is an
 *  unrecognised shape and refuses the whole unit. */
/** Sweep 7 (fixture 630): the stage registers whose value a header copied
 *  into a different target (`_e0_0 = r7`). The pattern binds only the target,
 *  so a read of the stage register after the unit (a hooks deps array
 *  `[r7, r6]`) would see nothing: those registers join state-escapes. */
/** `to = from` (both plain identifiers). */
export function isCopyStmt(s: Stmt | undefined, to: string, from: string): boolean {
  return s !== undefined && s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === to && s.expr.value.k === "ident" && s.expr.value.name === from;
}
export function headStage(stages: StageCopy[], prevStage: string, el: ArrayElement): ArrayElement {
  if (el.hole !== true && el.target !== undefined && el.target !== prevStage) stages.push({ reg: prevStage, from: el.target });
  return el;
}

/** §8.7: how many times each non-register name is bound or written anywhere
 *  in `fnBody`, nested closures included (assignment target, `init`,
 *  destructure pattern binding, and -- conservatively, as if a write --
 *  a nested function's name/parameter or a catch parameter that could
 *  shadow it). `identUses` counts a nested-closure write only as `nested`,
 *  which a read there also bumps, so it cannot prove "written once". One
 *  walk per function body, memoised. */
const slotWritesMemo = new WeakMap<readonly Stmt[], ReadonlyMap<string, number>>();
function slotWrites(fnBody: readonly Stmt[]): ReadonlyMap<string, number> {
  let m = slotWritesMemo.get(fnBody);
  if (m !== undefined) return m;
  const out = new Map<string, number>();
  const bump = (name: string): void => {
    if (!isRegisterName(name)) out.set(name, (out.get(name) ?? 0) + 1);
  };
  const pat = (p: Pattern): void => {
    if (p.k === "pid") bump(p.name);
    else if (p.k === "parr") {
      for (const el of p.elements) if (el.k !== "hole") pat(el.target);
    } else for (const pr of p.props) if (pr.value.k !== "hole") pat(pr.value.target);
  };
  walk(fnBody, {
    expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident") bump(e.target.name);
      else if (e.k === "destructure") pat(e.pattern);
      else if (e.k === "func") for (const q of e.params) bump(q.name);
    },
    stmt: (st) => {
      if (st.k === "init") bump(st.name);
      else if (st.k === "func") {
        bump(st.name);
        for (const q of st.params) bump(q.name);
      } else if (st.k === "try" && st.param !== null) bump(st.param);
    },
  });
  m = out;
  slotWritesMemo.set(fnBody, m);
  return m;
}

/** A stage register that is also some element's own target (hermesc reuses
 *  `a`'s stage as `b`'s direct-commit register) is bound by the pattern. */
function liveStages(stages: readonly StageCopy[], elements: readonly ArrayElement[]): StageCopy[] {
  const bound = new Set(elements.map((e) => e.target));
  return stages.filter((c) => !bound.has(c.reg));
}

/** §8.7: the live stage registers read after the run, as `reg = from`
 *  copies to re-emit after the pattern; null when one is read later but
 *  cannot be restored. A copy is exact only when the slot still holds the
 *  stage value at the run's end: `from` is a name this function declares
 *  (a captured slot of its own environment, so every writer is lexically
 *  inside `fnBody`), written exactly once in the whole function including
 *  nested closures (the header copy -- no iterator callback can change it),
 *  and the run does not write `reg` after that copy. A register live into
 *  an exception handler is refused (the copy runs only on normal exit). */
export function stageCopies(stages: readonly StageCopy[], elements: readonly ArrayElement[], run: readonly Stmt[], afterLive: ReadonlySet<string>, fnBody: readonly Stmt[], rawList: readonly Stmt[]): StageCopy[] | null {
  const out: StageCopy[] = [];
  for (const c of liveStages(stages, elements)) {
    if (!afterLive.has(c.reg)) continue;
    if (out.some((o) => o.reg === c.reg)) return null;
    if (isRegisterName(c.from) || !fnBody.some((s) => s.k === "decl" && s.names.includes(c.from))) return null;
    if ((slotWrites(fnBody).get(c.from) ?? 0) !== 1) return null;
    const h = run.findIndex((u) => u.k === "labeled" && isCopyStmt(u.body[0], c.from, c.reg));
    if (h < 0 || (defUse(run.slice(h)).get(c.reg)?.defs.length ?? 0) > 0) return null;
    if (exceptionLiveRegisters(fnBody, rawList).has(c.reg)) return null;
    out.push(c);
  }
  return out;
}

export function resolvePending(list: readonly Stmt[], fromIdx: number, prevStage: string, resolvedHead: string | null, prevInit: Expr | undefined): ArrayElement | null {
  if (resolvedHead !== null) return { target: resolvedHead, ...(prevInit !== undefined ? { init: prevInit } : {}) };
  if (isDeadFrom(list, fromIdx, prevStage)) {
    if (prevInit !== undefined) return null; // broken-threading: a defaulted element is never a hole
    return { hole: true };
  }
  return { target: prevStage, ...(prevInit !== undefined ? { init: prevInit } : {}) };
}

export function isUndefinedSentinel(u: Expr, fnBody: readonly Stmt[]): boolean {
  if (isUndefLit(u)) return true;
  if (!isIdent(u)) return false;
  return identUses(fnBody, u.name).nested === 0;
}

/** §8.11: a default that reads the undefined sentinel keeps it after the
 *  rewrite, so the writer restores it (`u = undefined` before the pattern).
 *  Sound only when every write of it in the run is `u = undefined`. */
export function withUReads(restore: readonly string[], uReads: readonly string[], run: readonly Stmt[]): readonly string[] | null {
  const out = [...restore];
  for (const u of uReads) {
    if (out.includes(u)) continue;
    let undef = 0;
    walk(run, { expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident" && e.target.name === u && isUndefLit(e.value)) undef++;
    } });
    if (undef === 0 || (defUse(run).get(u)?.defs.length ?? 0) !== undef) return null;
    out.push(u);
  }
  return out;
}

/** The sentinel registers the run writes and code outside the run reads
 *  (any read in the function beyond the run's own): deleting the run would
 *  leave those reads on a never-written register. */
export function liveSentinels(run: readonly Stmt[], us: readonly Expr[], fnBody: readonly Stmt[]): readonly string[] {
  const out: string[] = [];
  const inRun = defUse(run);
  const all = defUse(fnBody);
  for (const u of us) {
    if (!isIdent(u) || out.includes(u.name)) continue;
    const own = inRun.get(u.name);
    if (own === undefined || own.defs.length === 0) continue;
    if ((all.get(u.name)?.reads.length ?? 0) > own.reads.length) out.push(u.name);
  }
  return out;
}

/** The emitter's pc range guard `if (!(__pc >= lo && __pc <= hi)) { throw p; }`
 *  (re-derived here: a pass imports only the framework). */
export function pcGuardRange(s: Stmt | undefined, param: string): { readonly lo: string; readonly hi: string } | null {
  if (s === undefined || s.k !== "if" || s.else.length !== 0) return null;
  if (s.test.k !== "unary" || s.test.op !== "!") return null;
  const inner = s.test.arg;
  if (inner.k !== "logical" || inner.op !== "&&") return null;
  const l = inner.left;
  const r = inner.right;
  if (l.k !== "bin" || l.op !== ">=" || !isIdent(l.left) || l.left.name !== "__pc" || l.right.k !== "lit") return null;
  if (r.k !== "bin" || r.op !== "<=" || !isIdent(r.left) || r.left.name !== "__pc" || r.right.k !== "lit") return null;
  if (s.then.length !== 1 || s.then[0]!.k !== "throw" || !isIdent(s.then[0]!.arg) || s.then[0]!.arg.name !== param) return null;
  return { lo: l.right.text, hi: r.right.text };
}

export function asPcStore(s: Stmt | undefined): string | null {
  const a = s === undefined ? null : asIdentAssign(s);
  return a !== null && a.name === "__pc" && a.value.k === "lit" ? a.value.text : null;
}

export function isLitText(e: Expr, text: string): boolean {
  return e.k === "lit" && e.text === text;
}

/** Every write of `name` in `stmts` (through labeled/if bodies) is `name = 1`,
 *  and there is at least one. */
export function onlyWritesOne(stmts: readonly Stmt[], name: string): boolean {
  let seen = 0;
  let bad = false;
  const walk = (xs: readonly Stmt[]): void => {
    for (const x of xs) {
      if (x.k === "labeled") walk(x.body);
      else if (x.k === "if") {
        walk(x.then);
        walk(x.else);
      } else {
        const a = asIdentAssign(x);
        if (a !== null && a.name === name) {
          if (isLitText(a.value, "1")) seen++;
          else bad = true;
        } else if (identUses([x], name).writes > 0) bad = true;
      }
    }
  };
  walk(stmts);
  return !bad && seen > 0;
}

/** destr2-1130, §8.1: the array rest unit (§2.4) including its pc-tracked
 *  region. `Lr: { [real = prevStage;] arr = []; idx = 0; [one = 1;]
 *  [flag copies] if (done) break Lr; while (true) { <tail>; [idx2 = idx;]
 *  if (done') break Lr; [idx2 = idx;] try { __pc = k; arr[idx2] = v;
 *  __pc = k2; idx = idx2 + one; continue; } catch (e) { if (!(__pc >= k &&
 *  __pc <= k)) throw e; __exc = e; [rX = __exc;] Lc: { [rX = __exc;]
 *  if (done') break Lc; [it copies] __hbc_iterClose(it, true); break Lc; }
 *  throw rX; } } }`. The region guards exactly one statement — the append
 *  onto the fresh array — and its handler is exactly the standard
 *  close-if-not-done-then-rethrow protocol. */
export const NO_STORE: Stmt = { k: "comment", text: "" };
