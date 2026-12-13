// reg-split checker — docs/specs/passes/19-reg-split.md §6. Sound, and
// deliberately does not share fate with `match.ts`'s §4.2 interpreter for
// the soundness core (obligation 3): the coarse relation `R` below is its
// own, independent implementation — no import of anything from `match.ts`
// except the two plain utilities (`declaredNames`, `transformFrame`/
// `indexStatements` for occurrence enumeration) that are not part of the
// §4.2 analysis itself, exactly the precedent `var-naming/check.ts` sets by
// importing its own match's `declaredNames`.
import type { Stmt } from "../ast.ts";
import { defUse, freeNames, identicalTree, identUsesMany, isRegisterName, isSafeIdentifier, printProgram } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { declaredNames, indexStatements, transformFrame } from "./match.ts";
import type { OccKind } from "./match.ts";

const SUFFIXED_RE = /^(r\d+)_(\d+)$/;
const REG_RE = /^r\d+$/;

function stripName(name: string): string {
  const m = SUFFIXED_RE.exec(name);
  return m === null ? name : m[1]!;
}

// ---------------------------------------------------------------------------
// Obligation 1 — undo is byte-identical.
// ---------------------------------------------------------------------------

function renameExpr(e: import("../ast.ts").Expr, fn: (name: string) => string): import("../ast.ts").Expr {
  switch (e.k) {
    case "ident": {
      if (!isRegisterName(e.name)) return e;
      const to = fn(e.name);
      return to === e.name ? e : { ...e, name: to };
    }
    case "member":
    case "optmember": {
      const obj = renameExpr(e.obj, fn);
      const prop = e.computed ? renameExpr(e.prop, fn) : e.prop;
      return obj === e.obj && prop === e.prop ? e : { ...e, obj, prop };
    }
    case "call":
    case "optcall":
    case "new": {
      const callee = renameExpr(e.callee, fn);
      const args = e.args.map((a) => renameExpr(a, fn));
      return callee === e.callee && args.every((a, i) => a === e.args[i]) ? e : { ...e, callee, args };
    }
    case "bin":
    case "logical": {
      const left = renameExpr(e.left, fn);
      const right = renameExpr(e.right, fn);
      return left === e.left && right === e.right ? e : { ...e, left, right };
    }
    case "unary": {
      const arg = renameExpr(e.arg, fn);
      return arg === e.arg ? e : { ...e, arg };
    }
    case "assign": {
      const target = renameExpr(e.target, fn);
      const value = renameExpr(e.value, fn);
      return target === e.target && value === e.value ? e : { ...e, target, value };
    }
    case "cond": {
      const test = renameExpr(e.test, fn);
      const then = renameExpr(e.then, fn);
      const els = renameExpr(e.else, fn);
      return test === e.test && then === e.then && els === e.else ? e : { ...e, test, then, else: els };
    }
    case "array": {
      const elements = e.elements.map((x) => renameExpr(x, fn));
      return elements.every((x, i) => x === e.elements[i]) ? e : { ...e, elements };
    }
    case "object": {
      let changed = false;
      const props = e.props.map((p) => {
        if ("k" in p) {
          const arg = renameExpr(p.arg, fn);
          if (arg !== p.arg) changed = true;
          return arg === p.arg ? p : { ...p, arg };
        }
        // A computed key (\`{ [rN.State.X]: v }\`, folded by object-literal)
        // evaluates before its value and reads registers too (fixture 681).
        const keyExpr = p.keyExpr === undefined ? undefined : renameExpr(p.keyExpr, fn);
        const value = renameExpr(p.value, fn);
        if (value !== p.value || keyExpr !== p.keyExpr) changed = true;
        return value === p.value && keyExpr === p.keyExpr ? p : { ...p, value, ...(keyExpr === undefined ? {} : { keyExpr }) };
      });
      return changed ? { ...e, props } : e;
    }
    case "spread": {
      const arg = renameExpr(e.arg, fn);
      return arg === e.arg ? e : { ...e, arg };
    }
    case "seq": {
      const exprs = e.exprs.map((x) => renameExpr(x, fn));
      return exprs.every((x, i) => x === e.exprs[i]) ? e : { ...e, exprs };
    }
    case "template": {
      const exprs = e.exprs.map((x) => renameExpr(x, fn));
      return exprs.every((x, i) => x === e.exprs[i]) ? e : { ...e, exprs };
    }
    case "tagged": {
      const tag = renameExpr(e.tag, fn);
      const quasi = renameExpr(e.quasi, fn);
      return tag === e.tag && quasi === e.quasi ? e : { ...e, tag, quasi };
    }
    case "destructure": {
      // §3/§4.2: a register in a destructure pattern is never split, so
      // this pass never introduces a suffixed name here — the pattern's
      // `pid`s are left exactly as `match.ts`'s `isRegisterId` doc says.
      const source = renameExpr(e.source, fn);
      return source === e.source ? e : { ...e, source };
    }
    case "class": {
      // The evaluated parts only (`extends`, computed keys, field
      // initialisers); method bodies are separate frames.
      const superClass = e.superClass === null ? null : renameExpr(e.superClass, fn);
      let changed = superClass !== e.superClass;
      const members = e.members.map((m) => {
        const key = m.computed ? renameExpr(m.key, fn) : m.key;
        const value = m.kind === "field" && m.value !== null ? renameExpr(m.value, fn) : m.value;
        if (key === m.key && value === m.value) return m;
        changed = true;
        return { ...m, key, value };
      });
      return changed ? { ...e, superClass, members } : e;
    }
    default:
      return e; // lit, this, argumentsObject, func (separate frame), jsx (opt-in rung: an unstripped name is a refusal)
  }
}

function stripStmts(list: readonly Stmt[]): readonly Stmt[] {
  const one = (s: Stmt): Stmt => {
    switch (s.k) {
      case "expr":
        return { ...s, expr: renameExpr(s.expr, stripName) };
      case "decl": {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const n of s.names) {
          const stripped = stripName(n);
          if (!seen.has(stripped)) {
            seen.add(stripped);
            out.push(stripped);
          }
        }
        return { ...s, names: out };
      }
      case "init":
        return { ...s, name: stripName(s.name), value: renameExpr(s.value, stripName) };
      case "if":
        return { ...s, test: renameExpr(s.test, stripName), then: stripStmts(s.then), else: stripStmts(s.else) };
      case "while":
        return s.test === undefined ? { ...s, body: stripStmts(s.body) } : { ...s, test: renameExpr(s.test, stripName), body: stripStmts(s.body) };
      case "do-while":
        return { ...s, test: renameExpr(s.test, stripName), body: stripStmts(s.body) };
      case "for":
        return {
          ...s,
          init: s.init === null ? null : renameExpr(s.init, stripName),
          test: renameExpr(s.test, stripName),
          update: s.update === null ? null : renameExpr(s.update, stripName),
          body: stripStmts(s.body),
        };
      case "for-in":
      case "for-of":
        return { ...s, left: renameExpr(s.left, stripName), right: renameExpr(s.right, stripName), body: stripStmts(s.body) };
      case "labeled":
        return { ...s, body: stripStmts(s.body) };
      case "return":
        return { ...s, arg: s.arg === null ? null : renameExpr(s.arg, stripName) };
      case "throw":
        return { ...s, arg: renameExpr(s.arg, stripName) };
      case "try":
        return s.finalizer === undefined
          ? { ...s, block: stripStmts(s.block), handler: stripStmts(s.handler) }
          : { ...s, block: stripStmts(s.block), handler: stripStmts(s.handler), finalizer: stripStmts(s.finalizer) };
      case "switch":
        return { ...s, disc: renameExpr(s.disc, stripName), cases: s.cases.map((c) => ({ ...c, test: c.test === null ? null : renameExpr(c.test, stripName), body: stripStmts(c.body) })) };
      case "iife":
        return { ...s, body: stripStmts(s.body) };
      case "func":
        return s; // separate frame — never recurse
      default:
        return s; // break, continue, directive, comment, raw
    }
  };
  return list.map(one);
}

// ---------------------------------------------------------------------------
// Obligation 2 helper — occurrence enumeration via `match.ts`'s shared,
// order-defining traversal (plain reuse, not the §4.2 analysis).
// ---------------------------------------------------------------------------

/** Test-only work counter (docs/PERF-TESTS.md, F4): occurrence entries the
 *  obligation-3 def/use indexing visits. Reset by the counted test. */
export const checkScanStats = { occVisits: 0 };

export interface Occ {
  readonly reg: string;
  readonly kind: OccKind;
  readonly stmtIdx: number;
}

export function enumerate(list: readonly Stmt[]): readonly Occ[] {
  const stmtIndex = indexStatements(list);
  const out: Occ[] = [];
  transformFrame(list, stmtIndex, (reg, kind, _strong, stmtIdx) => {
    out.push({ reg, kind, stmtIdx });
    return undefined;
  });
  return out;
}

// ---------------------------------------------------------------------------
// Obligation 3 — the independent coarse relation R, computed entirely from
// `before` (`defUse` is the only framework helper reused; the strength
// classification, containment sets and spine-prefix test below are this
// checker's own code, not `match.ts`'s §4.2 interpreter).
// ---------------------------------------------------------------------------

interface Geometry {
  readonly chain: ReadonlyMap<number, readonly number[]>; // idx -> ancestor statement idxs, root-first
  // Parallel to `chain`: which list of each ancestor holds the statement
  // (`if` then 0 / else 1, `switch` case i, `try` block 0 / handler 1 /
  // finally 2, single-body constructs 0). Two statements under the same
  // ancestors sit in one list only if their arms agree too.
  readonly arms: ReadonlyMap<number, readonly number[]>;
  readonly isLoop: ReadonlySet<number>;
  readonly enclosingLoops: ReadonlyMap<number, ReadonlySet<number>>;
  readonly enclosingTries: ReadonlyMap<number, ReadonlySet<number>>;
  readonly tryHandlerOf: ReadonlyMap<number, number>; // idx -> the nearest try whose handler contains it
  readonly tryBlockOf: ReadonlyMap<number, ReadonlySet<number>>; // idx -> tries whose block contains it
  readonly statements: ReadonlyMap<number, Stmt>;
  readonly idxOf: ReadonlyMap<Stmt, number> | null; // inverse of `statements`; null if a node object repeats in the tree
}

function buildGeometry(fnBody: readonly Stmt[]): Geometry {
  const chain = new Map<number, readonly number[]>();
  const arms = new Map<number, readonly number[]>();
  const isLoop = new Set<number>();
  const enclosingLoops = new Map<number, ReadonlySet<number>>();
  const enclosingTries = new Map<number, ReadonlySet<number>>();
  const tryHandlerOf = new Map<number, number>();
  const statements = new Map<number, Stmt>();
  let idx = 0;
  const visit = (list: readonly Stmt[], ancestors: readonly number[], armPath: readonly number[], loops: ReadonlySet<number>, tries: ReadonlySet<number>): void => {
    for (const s of list) {
      const myIdx = idx++;
      statements.set(myIdx, s);
      chain.set(myIdx, ancestors);
      arms.set(myIdx, armPath);
      enclosingLoops.set(myIdx, loops);
      enclosingTries.set(myIdx, tries);
      switch (s.k) {
        case "if":
          visit(s.then, [...ancestors, myIdx], [...armPath, 0], loops, tries);
          visit(s.else, [...ancestors, myIdx], [...armPath, 1], loops, tries);
          break;
        case "while":
        case "do-while":
        case "for":
        case "for-in":
        case "for-of": {
          isLoop.add(myIdx);
          const nextLoops = new Set(loops);
          nextLoops.add(myIdx);
          visit(s.body, [...ancestors, myIdx], [...armPath, 0], nextLoops, tries);
          break;
        }
        case "labeled":
        case "iife":
          visit(s.body, [...ancestors, myIdx], [...armPath, 0], loops, tries);
          break;
        case "try": {
          const blockTries = new Set(tries);
          blockTries.add(myIdx);
          visit(s.block, [...ancestors, myIdx], [...armPath, 0], loops, blockTries);
          const handlerTries = new Set(tries);
          handlerTries.add(myIdx);
          const handlerStart = idx;
          visit(s.handler, [...ancestors, myIdx], [...armPath, 1], loops, handlerTries);
          // A `finally` body runs after the block and after the handler:
          // for R-catch it is treated as part of the handler (every block
          // def reaches it), and it sits outside the try for `intercepts`.
          visit(s.finalizer ?? [], [...ancestors, myIdx], [...armPath, 2], loops, tries);
          for (let h = handlerStart; h < idx; h++) tryHandlerOf.set(h, myIdx);
          break;
        }
        case "switch":
          for (const [ci, c] of s.cases.entries()) visit(c.body, [...ancestors, myIdx], [...armPath, ci], loops, tries);
          break;
        default:
          break; // func: separate frame
      }
    }
  };
  visit(fnBody, [], [], new Set(), new Set());
  const idxOf = new Map<Stmt, number>();
  for (const [i, st] of statements) idxOf.set(st, i);
  return { chain, arms, isLoop, enclosingLoops, enclosingTries, tryHandlerOf, tryBlockOf: new Map(), statements, idxOf: idxOf.size === statements.size ? idxOf : null };
}

/** `tryBlockOf` (which try(s)' own `block` list contains each idx, at any
 *  depth) is easiest as its own small pass — a statement is "in T's block"
 *  for every `try` ancestor T whose `block` (not `handler`) list is on the
 *  path to it. */
function markTryBlocks(fnBody: readonly Stmt[], tryBlockOf: Map<number, Set<number>>): void {
  let idx = 0;
  const visit = (list: readonly Stmt[], activeBlocks: readonly number[]): void => {
    for (const s of list) {
      const myIdx = idx++;
      for (const t of activeBlocks) {
        let set = tryBlockOf.get(myIdx);
        if (set === undefined) tryBlockOf.set(myIdx, (set = new Set()));
        set.add(t);
      }
      switch (s.k) {
        case "if":
          visit(s.then, activeBlocks);
          visit(s.else, activeBlocks);
          break;
        case "while":
        case "do-while":
        case "for":
        case "for-in":
        case "for-of":
        case "labeled":
        case "iife":
          visit(s.body, activeBlocks);
          break;
        case "try":
          visit(s.block, [...activeBlocks, myIdx]);
          visit(s.handler, activeBlocks);
          visit(s.finalizer ?? [], activeBlocks);
          break;
        case "switch":
          for (const c of s.cases) visit(c.body, activeBlocks);
          break;
        default:
          break;
      }
    }
  };
  visit(fnBody, []);
}

function isStrongDefOf(s: Stmt, reg: string): boolean {
  if (s.k === "init") return s.name === reg;
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === reg) return true;
  if (s.k === "for") {
    const isTop = (e: import("../ast.ts").Expr | null): boolean => e !== null && e.k === "assign" && e.target.k === "ident" && e.target.name === reg;
    return isTop(s.init) || isTop(s.update);
  }
  return false;
}

/** All def positions (statement idx) of `reg` in `before`, from `defUse`
 *  (framework) plus the virtual `d0` at idx `-1`. */
function defIdxs(fnDefUse: ReturnType<typeof defUse>, reg: string): number[] {
  const du = fnDefUse.get(reg);
  const idxs = du === undefined ? [] : [...du.defs];
  idxs.push(-1); // d0
  return idxs;
}
function useIdxs(fnDefUse: ReturnType<typeof defUse>, reg: string): number[] {
  const du = fnDefUse.get(reg);
  return du === undefined ? [] : [...du.reads];
}

function sharesLoop(geo: Geometry, dIdx: number, uIdx: number): boolean {
  const dLoops = new Set(geo.enclosingLoops.get(dIdx) ?? []);
  if (geo.isLoop.has(dIdx)) dLoops.add(dIdx);
  const uLoops = geo.enclosingLoops.get(uIdx) ?? new Set();
  const uAll = new Set(uLoops);
  if (geo.isLoop.has(uIdx)) uAll.add(uIdx);
  for (const l of dLoops) if (uAll.has(l)) return true;
  return false;
}

function reachesCatch(geo: Geometry, dIdx: number, uIdx: number): boolean {
  const T = geo.tryHandlerOf.get(uIdx);
  if (T === undefined) return false;
  if (dIdx === -1) return true; // d0 is before everything
  if (dIdx >= T) return (geo.tryBlockOf.get(dIdx) ?? new Set()).has(T) && dIdx < uIdx;
  return dIdx < T; // "before the try at any depth"
}

function isForInitTopDef(s: Stmt, reg: string): boolean {
  return s.k === "for" && s.init !== null && s.init.k === "assign" && s.init.target.k === "ident" && s.init.target.name === reg;
}

function intercepts(geo: Geometry, reg: string, kIdx: number, uIdx: number): boolean {
  const k = geo.statements.get(kIdx);
  if (k === undefined || !isStrongDefOf(k, reg)) return false;
  if (kIdx === uIdx) {
    // A `for` header's `init` and `test` share one statement idx (defUse's
    // convention). `init` always runs, exactly once, strictly before
    // `test` is ever evaluated — so an init-site def intercepts a same-idx
    // use (the test). An `update`-site def at this same idx must not: on
    // the very first `test`, `update` has not run yet.
    if (!isForInitTopDef(k, reg)) return false;
  } else {
    const chainK = geo.chain.get(kIdx) ?? [];
    const chainU = geo.chain.get(uIdx) ?? [];
    // Same ancestors are not enough: a def in an `if`'s then-arm (or an
    // earlier `switch` case) is not on the path to a use in the else-arm
    // (a later case). Every shared level must also be the same arm.
    const armsK = geo.arms.get(kIdx) ?? [];
    const armsU = geo.arms.get(uIdx) ?? [];
    if (armsK.some((a, i) => i < chainU.length && armsU[i] !== a)) return false;
    let gate: number;
    if (chainU.length === chainK.length && chainK.every((v, i) => v === chainU[i])) {
      gate = uIdx; // u directly in k's own list
    } else if (chainU.length > chainK.length && chainK.every((v, i) => v === chainU[i])) {
      gate = chainU[chainK.length]!;
    } else {
      return false; // u not under k's list at all
    }
    // `gate === kIdx` means `u` is nested *inside* the construct `k`
    // itself introduces (its body) rather than a later sibling in `Lk` —
    // only reachable when `k.k === "for"` (the one body-bearing kind
    // `isStrongDefOf` recognises). Its `init` always runs before the body
    // is ever entered, so that still intercepts; an `update`-site def does
    // not (the first body pass runs before `update` ever does).
    if (!(kIdx < gate) && !(gate === kIdx && isForInitTopDef(k, reg))) return false;
  }
  // "every try containing k also contains u" (conservative subset test).
  const triesK = geo.enclosingTries.get(kIdx) ?? new Set();
  const triesU = geo.enclosingTries.get(uIdx) ?? new Set();
  for (const t of triesK) if (!triesU.has(t)) return false;
  // Every loop containing `k` must also contain `u` — a `k` that only
  // conditionally/repeatedly runs inside some loop `L` does not *surely*
  // run before `u` unless `u` is inside `L` too (`L` might iterate zero
  // times, or `u`'s particular reach of the gate might not be the one
  // right after `k`'s last run). A `k` entirely outside every loop `u` is
  // in is not at risk from this: `k` ran once, unconditionally, strictly
  // before `u`'s loop was ever entered (the spine/gate test above already
  // established that), and no back edge of a loop `k` was never part of
  // can carry anything "around" it.
  const loopsK = new Set(geo.enclosingLoops.get(kIdx) ?? []);
  if (geo.isLoop.has(kIdx)) loopsK.add(kIdx);
  const loopsU = new Set(geo.enclosingLoops.get(uIdx) ?? []);
  if (geo.isLoop.has(uIdx)) loopsU.add(uIdx);
  for (const l of loopsK) if (!loopsU.has(l)) return false;
  return true;
}

function exprMentions(e: import("../ast.ts").Expr, reg: string): boolean {
  switch (e.k) {
    case "ident":
      return e.name === reg;
    case "member":
    case "optmember":
      return exprMentions(e.obj, reg) || (e.computed && exprMentions(e.prop, reg));
    case "call":
    case "optcall":
    case "new":
      return exprMentions(e.callee, reg) || e.args.some((a) => exprMentions(a, reg));
    case "bin":
    case "logical":
      return exprMentions(e.left, reg) || exprMentions(e.right, reg);
    case "unary":
      return exprMentions(e.arg, reg);
    case "assign":
      return exprMentions(e.target, reg) || exprMentions(e.value, reg);
    case "cond":
      return exprMentions(e.test, reg) || exprMentions(e.then, reg) || exprMentions(e.else, reg);
    case "array":
      return e.elements.some((x) => exprMentions(x, reg));
    case "seq":
    case "template":
      return e.exprs.some((x) => exprMentions(x, reg));
    default:
      return false; // lit, this, argumentsObject, object/spread/tagged/destructure/jsx/func: not for-header shapes
  }
}

/** `u` is a `for` header's `update`-field read, and a statement-level
 *  strong def of `reg` sits as a *direct* (unconditional) child of that
 *  same `for`'s own `body` list: `body` always runs, completely, before
 *  `update` ever does, on every iteration including the first — so that
 *  def shields any earlier def from reaching `update`. Only sound when
 *  `test` itself never reads `reg` (test's *first* evaluation runs before
 *  body ever has a chance to). This is the back-edge-shaped counterpart of
 *  `intercepts`'s ordinary forward dominance — R-loop does not cover it
 *  because the shielding def is *inside* the loop and `u` (the header) is
 *  outside no def-carrying construct itself. */
function forUpdateShielded(geo: Geometry, reg: string, uIdx: number): boolean {
  const u = geo.statements.get(uIdx);
  if (u === undefined || u.k !== "for") return false;
  if (exprMentions(u.test, reg)) return false;
  return u.body.some((s) => isStrongDefOf(s, reg));
}

// P-11a: this used to call `defIdxs(fnBody, reg)` itself — a fresh
// `defUse(fnBody)` whole-body walk (framework, uncached) — once per
// (def, use) pair in `check`'s double loop below, i.e. `O(defs x uses x
// body)` for every split register. The caller already has that same list
// (`defPositions`, computed once per register); passing it in makes this
// `O(defs)` per call, `O(defs^2 x uses)` total per register — no `body`
// factor — which is the pipeline-speed bottleneck (measured
// 13.6x, over the 12x ceiling).
function reachesSeq(geo: Geometry, defPositions: readonly number[], reg: string, dIdx: number, uIdx: number): boolean {
  if (!(dIdx < uIdx)) return false;
  if (forUpdateShielded(geo, reg, uIdx)) return false;
  for (const kIdx of defPositions) {
    if (kIdx <= dIdx || kIdx > uIdx) continue;
    if (intercepts(geo, reg, kIdx, uIdx)) return false;
  }
  return true;
}

/** R-seq refinement, consulted only when the index/spine arithmetic above
 *  relates a (d, u) pair the rewrite gave different names: a plain
 *  structured may-reach walk of `before` for that one pair. One boolean
 *  flag — "d's value may still be in `reg` here" — is carried forward
 *  through the statement tree: set after `d`, cleared by a statement-level
 *  strong def, joined (OR) at `if`/`switch` joins, labeled-block exits
 *  (`break L` contributions), loop exits and back edges (iterated to a
 *  fixpoint), and carried into a `catch` handler from *every* point of the
 *  `try` block. Reaching `u` with the flag set means `R(d, u)`. Anything
 *  this walk does not model exactly — a loop header as `d`, a
 *  `for-in`/`for-of` header or a header that also writes `reg` as `u`,
 *  `finally`, `classdecl`/`raw`, an unresolved jump target, a repeated
 *  node — answers "related" (the conservative side). An inline `iife` body
 *  is walked in place, its `return`s resuming after it. Different algorithm from match.ts's
 *  reaching-definitions fixpoint by design: it follows one pair, not sets. */
function pathReaches(geo: Geometry, fnBody: readonly Stmt[], reg: string, dIdx: number, uIdx: number, uHeaderDefs: boolean): boolean {
  const idxOf = geo.idxOf;
  if (idxOf === null) return true;
  const quiet = quietSubtrees(geo, fnBody);
  const inside = (i: number, x: number): boolean => x > i && x < quiet.end[i]!;
  interface Target { readonly label: string | null; readonly kind: "loop" | "switch" | "block" | "fn"; brk: boolean; cont: boolean }
  const targets: Target[] = [];
  const tryLive: boolean[] = [];
  let found = false;
  let bail = false;
  const markTry = (f: boolean): void => {
    if (f) for (let i = 0; i < tryLive.length; i++) tryLive[i] = true;
  };
  const resolve = (label: string | null, isContinue: boolean): Target | undefined => {
    for (let i = targets.length - 1; i >= 0; i--) {
      const t = targets[i]!;
      if (t.kind === "fn") return undefined; // jumps never cross the iife's function boundary
      if (label !== null ? t.label === label : t.kind === "loop" || (!isContinue && t.kind === "switch")) return isContinue && t.kind !== "loop" ? undefined : t;
    }
    return undefined;
  };
  const walk = (list: readonly Stmt[], flag: boolean): boolean => {
    let f = flag;
    for (const st of list) {
      if (found || bail) return false;
      f = step(st, f);
    }
    return f;
  };
  const step = (st: Stmt, flag: boolean): boolean => {
    let f = flag;
    const i = idxOf.get(st);
    if (i === undefined) { bail = true; return false; }
    // Flag clear, and neither `d` nor `u` at or under `st`: the walk of a
    // quiet subtree would end with the flag still clear and change nothing
    // (no jump leaves it, nothing in it bails), so it is not walked.
    if (!f && quiet.quiet[i] === 1 && i !== dIdx && i !== uIdx && !inside(i, dIdx) && !inside(i, uIdx)) return false;
    const isLoopStmt = st.k === "while" || st.k === "do-while" || st.k === "for" || st.k === "for-in" || st.k === "for-of";
    // A loop header as `u` is modelled when its only occurrences of `reg`
    // are reads and the loop is `while`/`for` (every header read happens at
    // loop entry or after an iteration, i.e. under the fixpoint entry flag)
    // or `do-while` (its test runs after the body, under end ∪ continue).
    // `for-in`/`for-of` headers, a header that also writes `reg`, and a loop
    // header as `d` stay conservative.
    const uLoop = isLoopStmt && i === uIdx && !uHeaderDefs && (st.k === "while" || st.k === "do-while" || st.k === "for");
    // A `for-in`/`for-of` whose binding (`left`) is a plain identifier: its
    // `right` is evaluated once, at loop entry (so a header use is reached
    // iff the flag is set there), and when the binding is `reg` itself it is
    // a strong def at the top of every iteration (so the body is entered
    // with the flag set iff that def is `d`). Any other `left` shape (a
    // member or destructuring target) as `d`/`u` stays conservative.
    const eachIdent = (st.k === "for-in" || st.k === "for-of") && st.left.k === "ident";
    const bindsReg = eachIdent && st.left.k === "ident" && st.left.name === reg;
    const eachOk = eachIdent && (i !== dIdx || bindsReg);
    if (isLoopStmt && (i === uIdx || i === dIdx) && !uLoop && !eachOk) { bail = true; return false; }
    markTry(f);
    if (i === uIdx && f && st.k !== "do-while") { found = true; return false; }
    if (i === dIdx) { f = true; markTry(f); }
    switch (st.k) {
      case "expr":
      case "init":
        return i !== dIdx && isStrongDefOf(st, reg) ? false : f;
      case "decl":
      case "func":
      case "comment":
      case "directive":
        return f;
      case "return": {
        // Inside an inline `iife` body a `return` leaves only the iife:
        // flow resumes after it (the iife's own "break").
        for (let j = targets.length - 1; j >= 0; j--) if (targets[j]!.kind === "fn") { targets[j]!.brk ||= f; break; }
        return false;
      }
      case "throw":
        return false; // a throw inside a try already reached its handler via markTry
      case "iife": {
        const t: Target = { label: null, kind: "fn", brk: false, cont: false };
        targets.push(t);
        const end = walk(st.body, f);
        targets.pop();
        return end || t.brk;
      }
      case "if": {
        const a = walk(st.then, f);
        const b = walk(st.else, f);
        return a || b;
      }
      case "labeled": {
        const t: Target = { label: st.label, kind: "block", brk: false, cont: false };
        targets.push(t);
        const end = walk(st.body, f);
        targets.pop();
        return end || t.brk;
      }
      case "break":
      case "continue": {
        const t = resolve(st.label, st.k === "continue");
        if (t === undefined) { bail = true; return false; }
        if (st.k === "break") t.brk ||= f;
        else t.cont ||= f;
        return false;
      }
      case "switch": {
        const t: Target = { label: null, kind: "switch", brk: false, cont: false };
        targets.push(t);
        let fall = false;
        for (const c of st.cases) fall = walk(c.body, f || fall);
        targets.pop();
        return fall || t.brk || f;
      }
      case "while":
      case "do-while":
      case "for":
      case "for-in":
      case "for-of": {
        if (bindsReg) {
          const t: Target = { label: st.label, kind: "loop", brk: false, cont: false };
          targets.push(t);
          const end = walk(st.body, i === dIdx);
          targets.pop();
          // Zero iterations keep the entry value; otherwise the body's end,
          // a `continue` or a `break` leaves the last iteration's value.
          return f || end || t.cont || t.brk;
        }
        const t: Target = { label: st.label, kind: "loop", brk: false, cont: false };
        let entry = f;
        let end = false;
        for (let n = 0; n < 4; n++) {
          targets.push(t);
          end = walk(st.body, entry);
          targets.pop();
          const next = f || end || t.cont;
          if (next === entry) break;
          entry = next;
        }
        if (entry !== (f || end || t.cont)) { bail = true; return false; }
        if (uLoop && (st.k === "do-while" ? end || t.cont : entry)) { found = true; return false; }
        return entry || end || t.cont || t.brk;
      }
      case "try": {
        if (st.finalizer !== undefined || st.hasCatch === false) { bail = true; return false; }
        tryLive.push(f);
        const blockEnd = walk(st.block, f);
        const live = tryLive.pop()!;
        markTry(live);
        const handlerEnd = walk(st.handler, live);
        return blockEnd || handlerEnd;
      }
      default:
        bail = true; // classdecl, raw, anything unmodelled
        return false;
    }
  };
  walk(fnBody, dIdx === -1);
  return found || bail;
}

/** Per statement index of `geo` (pre-order, as `buildGeometry` numbers
 *  them): `end` = one past its subtree's last index, and `quiet` = 1 when
 *  `pathReaches`'s walk of that subtree can never bail (no `try` with a
 *  `finally`/without a catch, no statement kind the walk does not model)
 *  and every `break`/`continue` in it resolves -- by `pathReaches`'s own
 *  `resolve` rules -- to a target at or under the statement. Pure in the
 *  tree, so memoised per geometry. */
const quietMemo = new WeakMap<Geometry, { readonly end: Int32Array; readonly quiet: Uint8Array }>();
function quietSubtrees(geo: Geometry, fnBody: readonly Stmt[]): { readonly end: Int32Array; readonly quiet: Uint8Array } {
  const hit = quietMemo.get(geo);
  if (hit !== undefined) return hit;
  const n = geo.statements.size;
  const end = new Int32Array(n);
  const quiet = new Uint8Array(n);
  interface T { readonly label: string | null; readonly kind: "loop" | "switch" | "block" | "fn"; readonly idx: number }
  const targets: T[] = [];
  let idx = 0;
  // Each returns the lowest target index any jump in it resolves to
  // (-1 = some jump does not resolve, or something bails), Infinity = none.
  const resolveIdx = (label: string | null, isContinue: boolean): number => {
    for (let k = targets.length - 1; k >= 0; k--) {
      const t = targets[k]!;
      if (t.kind === "fn") return -1;
      if (label !== null ? t.label === label : t.kind === "loop" || (!isContinue && t.kind === "switch")) return isContinue && t.kind !== "loop" ? -1 : t.idx;
    }
    return -1;
  };
  const list = (l: readonly Stmt[]): number => {
    let low = Infinity;
    for (const st of l) low = Math.min(low, one(st));
    return low;
  };
  const under = (t: T, l: readonly Stmt[]): number => {
    targets.push(t);
    const low = list(l);
    targets.pop();
    return low;
  };
  const one = (st: Stmt): number => {
    const i = idx++;
    let low: number;
    switch (st.k) {
      case "expr": case "init": case "decl": case "func": case "comment": case "directive": case "return": case "throw":
        low = Infinity;
        break;
      case "break": case "continue":
        low = resolveIdx(st.label, st.k === "continue");
        break;
      case "iife":
        low = under({ label: null, kind: "fn", idx: i }, st.body);
        break;
      case "if":
        low = Math.min(list(st.then), list(st.else));
        break;
      case "labeled":
        low = under({ label: st.label, kind: "block", idx: i }, st.body);
        break;
      case "switch": {
        targets.push({ label: null, kind: "switch", idx: i });
        low = Infinity;
        for (const c of st.cases) low = Math.min(low, list(c.body));
        targets.pop();
        break;
      }
      case "while": case "do-while": case "for": case "for-in": case "for-of":
        low = under({ label: st.label, kind: "loop", idx: i }, st.body);
        break;
      case "try": {
        low = Math.min(list(st.block), list(st.handler), list(st.finalizer ?? []));
        if (st.finalizer !== undefined || st.hasCatch === false) low = -1;
        break;
      }
      default:
        low = -1;
        break;
    }
    end[i] = idx;
    quiet[i] = low >= i ? 1 : 0;
    return low;
  };
  list(fnBody);
  // A numbering that disagrees with buildGeometry's (it cannot, the two
  // walks visit the same lists in the same order) disables skipping.
  const res = idx === n ? { end, quiet } : { end, quiet: new Uint8Array(n) };
  quietMemo.set(geo, res);
  return res;
}

/** Intra-statement refinement for a use statement `u` that also writes
 *  `reg` (`(r1 = "x", f(r1))`): this checker's own evaluation-order walk of
 *  `after`'s copy of `u`. A read of `reg` before any write in the statement
 *  is *exposed* (it sees whatever reaches the statement); a read after an
 *  unconditional nested write sees that write, and must carry its exact
 *  name — checked here, so a shielded read never escapes validation.
 *  Answers `null` (fall back to "every occurrence must agree") for any
 *  statement or expression kind it does not model, and for a write in a
 *  conditionally evaluated position (`&&`/`||`/`??` right, `?:` arms,
 *  optional-chain tails). `"bad"` = a shielded read misnamed. */
function intraExposed(st: Stmt, reg: string): readonly string[] | "bad" | null {
  let e: import("../ast.ts").Expr;
  if (st.k === "expr") e = st.expr;
  else if ((st.k === "return" || st.k === "throw") && st.arg !== null) e = st.arg;
  else return null;
  const exposed: string[] = [];
  let cur: string | null = null;
  let unknown = false;
  let bad = false;
  const is = (name: string): boolean => stripName(name) === reg;
  const go = (x: import("../ast.ts").Expr, cond: boolean): void => {
    if (unknown || bad) return;
    switch (x.k) {
      case "ident":
        if (!is(x.name)) return;
        if (cur === null) exposed.push(x.name);
        else if (x.name !== cur) bad = true;
        return;
      case "lit":
      case "this":
      case "regex":
      case "argumentsObject":
        return;
      case "member":
        go(x.obj, cond);
        if (x.computed) go(x.prop, cond);
        return;
      case "optmember":
        go(x.obj, cond);
        if (x.computed) go(x.prop, true);
        return;
      case "call":
      case "new":
        go(x.callee, cond);
        for (const a of x.args) go(a, cond);
        return;
      case "optcall":
        go(x.callee, cond);
        for (const a of x.args) go(a, true);
        return;
      case "bin":
        go(x.left, cond);
        go(x.right, cond);
        return;
      case "logical":
        go(x.left, cond);
        go(x.right, true);
        return;
      case "cond":
        go(x.test, cond);
        go(x.then, true);
        go(x.else, true);
        return;
      case "unary":
        go(x.arg, cond);
        return;
      case "array":
        for (const el of x.elements) go(el, cond);
        return;
      case "seq":
      case "template":
        for (const el of x.exprs) go(el, cond);
        return;
      case "assign":
        if (x.target.k === "ident") {
          go(x.value, cond);
          if (!is(x.target.name)) return;
          if (cond) { unknown = true; return; }
          cur = x.target.name;
          return;
        }
        if (x.target.k === "member") {
          go(x.target, cond);
          go(x.value, cond);
          return;
        }
        unknown = true;
        return;
      default:
        unknown = true; // object, spread, tagged, func, jsx, destructure, ...
        return;
    }
  };
  go(e, false);
  if (bad) return "bad";
  return unknown ? null : exposed;
}

/** Every register whose split must be validated: those `after`'s `decl`
 *  introduced a suffixed name for. */
function splitRegisters(before: readonly Stmt[], after: readonly Stmt[]): Set<string> | null {
  const beforeDecl = before.find((s): s is Stmt & { k: "decl" } => s.k === "decl");
  const afterDecl = after.find((s): s is Stmt & { k: "decl" } => s.k === "decl");
  if (beforeDecl === undefined || afterDecl === undefined) return null;
  const regs = new Set<string>();
  for (const n of afterDecl.names) {
    const m = SUFFIXED_RE.exec(n);
    if (m !== null) regs.add(m[1]!);
  }
  return regs;
}

/** Per split register: stmtIdx -> positions in `occs` (ascending) of its
 *  defs and of its uses. */
export interface RegOccIndex {
  readonly def: ReadonlyMap<number, readonly number[]>;
  readonly use: ReadonlyMap<number, readonly number[]>;
}
const EMPTY_OCC_INDEX: RegOccIndex = { def: new Map(), use: new Map() };

/** Groups `occs` (positions ascending, per-stmtIdx maps in first-seen order
 *  -- exactly what a per-register filtering scan builds) for every register
 *  in `regs`, in one pass over `occs`. Registers with no occurrence are
 *  absent (callers fall back to empty maps). */
export function groupOccurrences(occs: readonly Occ[], regs: ReadonlySet<string>): Map<string, RegOccIndex> {
  const out = new Map<string, { def: Map<number, number[]>; use: Map<number, number[]> }>();
  for (let i = 0; i < occs.length; i++) {
    checkScanStats.occVisits++;
    const o = occs[i]!;
    if (!regs.has(o.reg)) continue;
    let g = out.get(o.reg);
    if (g === undefined) out.set(o.reg, (g = { def: new Map(), use: new Map() }));
    const m = o.kind === "def" ? g.def : g.use;
    let arr = m.get(o.stmtIdx);
    if (arr === undefined) m.set(o.stmtIdx, (arr = []));
    arr.push(i);
  }
  return out;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], _ctx: PassContext): CheckResult {
  const splitRegs = splitRegisters(before, after);
  if (splitRegs === null || splitRegs.size === 0) {
    return { ok: false, reason: "unexpected shape: reg-split only ever expands the leading decl, nothing else" };
  }
  for (const r of splitRegs) if (!REG_RE.test(r)) return { ok: false, reason: "unexpected shape: a split base name was not a plain register" };

  // Obligation 1: undo is byte-identical.
  const undone = stripStmts(after);
  if (!identicalTree(before, undone) && printProgram(before) !== printProgram(undone)) {
    return { ok: false, reason: "the rewrite is not a pure rename: undoing it does not reproduce the original source" };
  }

  // Obligation 2: occurrence bijection, and no split name leaked into a
  // nested frame.
  const beforeOccs = enumerate(before);
  const afterOccs = enumerate(after);
  if (beforeOccs.length !== afterOccs.length) {
    return { ok: false, reason: "the rewrite changed the number of register occurrences" };
  }
  const suffixedNames = new Set<string>();
  for (let i = 0; i < beforeOccs.length; i++) {
    const b = beforeOccs[i]!;
    const a = afterOccs[i]!;
    if (b.kind !== a.kind || b.stmtIdx !== a.stmtIdx) {
      return { ok: false, reason: "the rewrite changed which statement an occurrence belongs to" };
    }
    if (stripName(a.reg) !== b.reg) {
      return { ok: false, reason: "occurrence bijection: an occurrence's stripped name does not match the original" };
    }
    if (a.reg !== b.reg) suffixedNames.add(a.reg);
  }
  for (const name of suffixedNames) if (!SUFFIXED_RE.test(name)) return { ok: false, reason: "coarse-reach-crosses-split" };
  // One walk for every split name (was one whole-body walk per name).
  const splitUses = identUsesMany(after, suffixedNames);
  for (const name of suffixedNames) {
    if (splitUses.get(name)!.nested > 0) return { ok: false, reason: "the split name is referenced from a nested function" };
  }

  // Obligation 4: name hygiene.
  const freeBefore = freeNames(before);
  const declaredBefore = declaredNames(before);
  for (const name of suffixedNames) {
    if (!isSafeIdentifier(name)) return { ok: false, reason: "reserved-word" };
    if (freeBefore.has(name) || declaredBefore.has(name)) return { ok: false, reason: "captures-free-name" };
  }
  const afterDecl = after.find((s): s is Stmt & { k: "decl" } => s.k === "decl")!;
  for (const name of suffixedNames) if (!afterDecl.names.includes(name)) return { ok: false, reason: "the split name is missing from the leading decl" };

  // Obligation 3 — the soundness core: an independent coarse relation R.
  const geo = buildGeometry(before);
  const tryBlockOf = new Map<number, Set<number>>();
  markTryBlocks(before, tryBlockOf);
  const geo2: Geometry = { ...geo, tryBlockOf };
  const geoAfter = buildGeometry(after); // same statement numbering (bijection above)

  // Map each original occurrence (by its position in `beforeOccs`) to the
  // name it was given in `after` — the ground truth for "same name" below.
  const nameAt: string[] = afterOccs.map((o) => o.reg);

  const beforeDefUse = defUse(before); // one walk, not two per split register
  // F4a: occurrence-list positions of each def/use, grouped for every split
  // register in ONE pass over `beforeOccs` (was one full scan per register,
  // O(registers x occurrences)).
  const occIndex = groupOccurrences(beforeOccs, splitRegs);
  for (const reg of splitRegs) {
    const defPositions = defIdxs(beforeDefUse, reg); // includes d0 at -1
    const uses = useIdxs(beforeDefUse, reg);
    const { def: occIndexOfDef, use: occIndexOfUse } = occIndex.get(reg) ?? EMPTY_OCC_INDEX;
    // `d0`'s "name" for the R comparison: web 1 always keeps `reg` (§5), and
    // `d0` — nothing precedes function entry — can only ever be part of
    // web 1, so its ground-truth name is always the plain `reg`.
    const nameOfDef = (dIdx: number): string[] => (dIdx === -1 ? [reg] : (occIndexOfDef.get(dIdx) ?? []).map((i) => nameAt[i]!));
    for (const dIdx of defPositions) {
      const dNames = nameOfDef(dIdx);
      for (const uIdx of uses) {
        let uNames = (occIndexOfUse.get(uIdx) ?? []).map((i) => nameAt[i]!);
        if (occIndexOfDef.has(uIdx) && dIdx !== uIdx) {
          const afterU = geoAfter.statements.get(uIdx);
          const ex = afterU === undefined ? null : intraExposed(afterU, reg);
          if (ex === "bad") return { ok: false, reason: "coarse-reach-crosses-split" };
          if (ex !== null) uNames = [...ex];
        }
        if (dNames.every((dn) => uNames.every((un) => un === dn))) continue; // same name: nothing to prove
        const related = sharesLoop(geo2, dIdx, uIdx) || reachesCatch(geo2, dIdx, uIdx) || (reachesSeq(geo2, defPositions, reg, dIdx, uIdx) && pathReaches(geo2, before, reg, dIdx, uIdx, occIndexOfDef.has(uIdx)));
        if (related) return { ok: false, reason: "coarse-reach-crosses-split" };
      }
    }
  }

  return { ok: true };
}
