// switch-chain checker -- docs/specs/passes/10-switch-raise.md section 4a.
//
// Independent of match.ts: it does not re-run the rules, it *executes* both
// lists. For every case constant that appears on either side, plus one value
// that matches none, a small path interpreter walks `before` and `after`
// (labelled blocks, `break`/`continue`, `if (K === d)` tests, `switch (d)`
// with fall-through) and records the statements it passes through as opaque
// atoms plus the way the list completes. The rewrite is accepted only when
// every value yields the same atom sequence and the same completion on both
// sides. Soundness side conditions, each re-derived here:
//
// * `d` is a non-global local that no closure captures, so only an atom that
//   assigns it can change it; a test after such an atom refuses.
// * an atom must not contain a jump to a label declared inside the site, nor
//   a bare `break` (whose target would depend on the new switch).
// * a constant temp `t = K` is skipped only when `t` has exactly one read and
//   one write in the whole function.
// * the site's free names are unchanged (the driver parses the whole
//   function after the pass; a site list alone may name outer labels).
import type { Expr, Stmt } from "../ast.ts";
import { freeNames, identUses, isRegisterName } from "../ast.ts";
import type { CheckResult, PassContext } from "../types.ts";
import { fnUses } from "./match.ts";

class Refuse extends Error {}
type Completion = { readonly k: "normal" } | { readonly k: "break" | "continue"; readonly label: string | null } | { readonly k: "exit" };
const NORMAL: Completion = { k: "normal" };
const OTHER = "\u0000other";

const strip = (s: unknown): string => JSON.stringify(s, (k, v) => (k === "origin" ? undefined : v));

function kids(s: Stmt): { lists: readonly (readonly Stmt[])[]; loopLike: boolean } {
  switch (s.k) {
    case "if": return { lists: [s.then, s.else], loopLike: false };
    case "labeled": return { lists: [s.body], loopLike: false };
    case "while": case "do-while": case "for": case "for-in": case "for-of": return { lists: [s.body], loopLike: true };
    case "switch": return { lists: s.cases.map((c) => c.body), loopLike: true };
    case "try": return { lists: [s.block, s.handler, ...(s.finalizer ? [s.finalizer] : [])], loopLike: false };
    default: return { lists: [], loopLike: false };
  }
}

/** `target` is `list` or one of the statement lists nested in it. */
function contains(list: readonly Stmt[], target: readonly Stmt[]): boolean {
  if (list === target) return true;
  return list.some((s) => s.k !== "func" && kids(s).lists.some((l) => contains(l, target)));
}

function labelsIn(stmts: readonly Stmt[], out: Set<string>): Set<string> {
  for (const s of stmts) {
    if (s.k === "labeled") out.add(s.label);
    if ((s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of") && s.label !== null) out.add(s.label);
    for (const l of kids(s).lists) labelsIn(l, out);
  }
  return out;
}

/** Does `s` jump to a site label, or hold a bare `break` not captured inside it? */
function badAtom(s: Stmt, site: ReadonlySet<string>, captured: boolean): boolean {
  if ((s.k === "break" || s.k === "continue") && s.label !== null && site.has(s.label)) return true;
  if (s.k === "break" && s.label === null && !captured) return true;
  const { lists, loopLike } = kids(s);
  return lists.some((l) => l.some((x) => badAtom(x, site, captured || loopLike)));
}

interface Run { readonly v: string; readonly trace: string[]; tested: boolean; dirty: boolean; readonly choices: [number, number][]; pos: number; readonly pending: Map<string, string> }

/** Any `break`/`continue` in `stmts` (nested functions aside)? */
function anyJump(stmts: readonly Stmt[]): boolean {
  return stmts.some((s) => s.k === "break" || s.k === "continue" || (s.k !== "func" && kids(s).lists.some(anyJump)));
}
/** `s` holds no jump and cannot complete normally (every way out of it is
 *  a `return`/`throw`). */
function exits(s: Stmt): boolean {
  if (s.k === "return" || s.k === "throw") return true;
  if (anyJump([s])) return false;
  const all = (l: readonly Stmt[]): boolean => l.some(exits);
  if (s.k === "if") return all(s.then) && all(s.else);
  if (s.k === "switch") return s.cases.some((c) => c.test === null) && s.cases.length > 0 && all(s.cases[s.cases.length - 1]!.body);
  if (s.k === "labeled") return all(s.body);
  return false;
}

export function check(before: readonly Stmt[], after: readonly Stmt[], ctx: PassContext): CheckResult {
  const fnBody = ctx.fnBody ?? before;
  // The discriminant: the first switch in `after` that `before` lacks.
  const beforeSwitches = new Set<string>();
  const collect = (l: readonly Stmt[], f: (s: Stmt & { k: "switch" }) => void): void => { for (const s of l) { if (s.k === "switch") f(s); for (const k of kids(s).lists) collect(k, f); } };
  collect(before, (s) => beforeSwitches.add(strip(s)));
  let d: string | null = null;
  collect(after, (s) => { if (d === null && !beforeSwitches.has(strip(s)) && s.disc.k === "ident") d = s.disc.name; });
  if (d === null) return { ok: false, reason: "no new switch in after" };
  const disc: string = d;
  if (!(isRegisterName(disc) || fnBody.some((s) => (s.k === "decl" && s.names.includes(disc)) || (s.k === "init" && s.name === disc)))) return { ok: false, reason: "discriminant is not a local" };
  if (fnUses(fnBody, disc).nested !== 0) return { ok: false, reason: "discriminant is captured by a closure" };
  const site = labelsIn(after, labelsIn(before, new Set()));
  // A temp store `t = K` is skipped only when no other read of `t` can see
  // it: every statement that itself reads `t` (child lists aside) must sit
  // right after a store to `t` that does not read `t`, and no loop head may
  // mention `t` (it is re-read after the body).
  // A literal store `t = K` is skipped (its value fed only to compares) when
  // a forward may-reach flow over the whole function finds no other read of
  // `t` that the store can reach. The flow state is the set of literal
  // stores of `t` that may hold at a point.
  // Only compares the raise consumes are exempt: statements of `before` that
  // `after` no longer contains. A compare outside the site (a later switch on
  // the same discriminant reusing the register) or one kept verbatim in an
  // arm reads the stored value (hunte-1214, fixture 1180).
  const deep = (l: readonly Stmt[], out: Set<Stmt>): Set<Stmt> => { for (const x of l) { out.add(x); if (x.k !== "func") for (const k of kids(x).lists) deep(k, out); } return out; };
  const keptAfter = deep(after, new Set());
  const consumed = new Set([...deep(before, new Set())].filter((x) => !keptAfter.has(x)));
  const liveOf = new Map<string, Set<Stmt> | null>();
  const live = (name: string): Set<Stmt> | null => {
    if (liveOf.has(name)) return liveOf.get(name)!;
    const isT = (e: Expr): boolean => e.k === "ident" && e.name === name;
    const own = (s: Stmt): Stmt => {
      switch (s.k) {
        case "if": return { ...s, then: [], else: [] };
        case "switch": return { ...s, cases: s.cases.map((c) => ({ test: c.test, body: [] })) };
        case "labeled": case "func": case "classdecl": case "try": return { k: "comment", text: "" };
        case "while": case "do-while": case "for": case "for-in": case "for-of": return { ...s, body: [] } as Stmt;
        default: return s;
      }
    };
    class Bad extends Error {}
    type St = ReadonlySet<Stmt>;
    type Flow = { out: St | null; jumps: Map<string, St> };
    const EMPTY: St = new Set();
    const used = new Set<Stmt>();
    const or = (a: St | null, b: St | null): St | null => (a === null ? b : b === null ? a : new Set([...a, ...b]));
    const merge = (into: Map<string, St>, from: Map<string, St>): void => { for (const [k, v] of from) into.set(k, or(into.get(k) ?? null, v)!); };
    const flowList = (l: readonly Stmt[], inSt: St): Flow => {
      let cur: St | null = inSt;
      const jumps = new Map<string, St>();
      for (const s of l) {
        if (cur === null) break;
        const f = flowStmt(s, cur);
        merge(jumps, f.jumps);
        cur = f.out;
      }
      return { out: cur, jumps };
    };
    const flowStmt = (s: Stmt, st: St): Flow => {
      const o = own(s);
      const u = identUses([o], name);
      if ((s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of") && u.reads + u.writes > 0) throw new Bad();
      if (u.reads > 0) {
        // only a compare against the discriminant is consumed by the raise; a
        // compare against anything else (an inner switch reusing the constant)
        // is a real read of the stored value (hunt4-1214, fixture 1030)
        const other = s.k === "if" && s.test.k === "bin" ? (isT(s.test.left) ? s.test.right : s.test.left) : null;
        const cmp = consumed.has(s) && s.k === "if" && s.test.k === "bin" && (s.test.op === "===" || s.test.op === "!==") && (isT(s.test.left) || isT(s.test.right)) && other !== null && other.k === "ident" && other.name === disc && other.global !== true;
        if (!cmp) for (const x of st) used.add(x);
      }
      const none = new Map<string, St>();
      switch (s.k) {
        case "expr":
          if (s.expr.k === "assign" && isT(s.expr.target)) return { out: s.expr.value.k === "lit" ? new Set([s]) : EMPTY, jumps: none };
          return { out: u.writes > 0 ? EMPTY : st, jumps: none };
        case "return": case "throw": return { out: null, jumps: none };
        case "break": case "continue": return { out: null, jumps: new Map([[`${s.k}:${s.label ?? ""}`, st]]) };
        case "if": {
          const a = flowList(s.then, st), b = flowList(s.else, st);
          merge(a.jumps, b.jumps);
          return { out: or(a.out, b.out), jumps: a.jumps };
        }
        case "labeled": {
          const f = flowList(s.body, st);
          const k = `break:${s.label}`;
          const out = or(f.out, f.jumps.get(k) ?? null);
          f.jumps.delete(k);
          return { out, jumps: f.jumps };
        }
        case "switch": {
          let cur: St | null = null;
          const jumps = new Map<string, St>();
          for (const c of s.cases) { const f = flowList(c.body, or(cur, st)!); merge(jumps, f.jumps); cur = f.out; }
          let out = or(cur, jumps.get("break:") ?? null);
          jumps.delete("break:");
          if (!s.cases.some((c) => c.test === null)) out = or(out, st);
          return { out, jumps };
        }
        case "while": case "do-while": case "for": case "for-in": case "for-of": {
          const lab = s.label ?? "";
          let entry: St = st;
          let f = flowList(s.body, entry);
          for (let n = 0; n < 4; n++) {
            const next = or(entry, or(f.out, or(f.jumps.get("continue:") ?? null, lab !== "" ? f.jumps.get(`continue:${lab}`) ?? null : null)))!;
            if (next.size === entry.size) break;
            entry = next;
            f = flowList(s.body, entry);
            if (n === 3) throw new Bad();
          }
          const jumps = new Map(f.jumps);
          const out = or(entry, or(f.out, or(jumps.get("break:") ?? null, lab !== "" ? jumps.get(`break:${lab}`) ?? null : null)));
          for (const k of ["break:", "continue:", `break:${lab}`, `continue:${lab}`]) jumps.delete(k);
          return { out, jumps };
        }
        case "try": {
          const writes = identUses(s.block, name).writes > 0;
          const a = flowList(s.block, st);
          // the handler may start after any store in the block
          const b = flowList(s.handler, writes ? new Set([...st, ...litStores(s.block)]) : st);
          merge(a.jumps, b.jumps);
          let out = or(a.out, b.out);
          if (s.finalizer) {
            const f = flowList(s.finalizer, new Set([...st, ...litStores(s.block), ...litStores(s.handler), ...(out ?? [])]));
            merge(a.jumps, f.jumps);
            out = f.out === null ? null : or(out, f.out);
          }
          return { out, jumps: a.jumps };
        }
        default: return { out: u.writes > 0 ? EMPTY : st, jumps: none };
      }
    };
    const litStores = (l: readonly Stmt[]): Stmt[] => {
      const out: Stmt[] = [];
      const go = (m: readonly Stmt[]): void => { for (const x of m) { if (x.k === "expr" && x.expr.k === "assign" && isT(x.expr.target) && x.expr.value.k === "lit") out.push(x); if (x.k !== "func") kids(x).lists.forEach(go); } };
      go(l);
      return out;
    };
    let res: Set<Stmt> | null = used;
    if (!isRegisterName(name) || fnUses(fnBody, name).nested !== 0) res = null;
    else try { flowList(fnBody, EMPTY); } catch (e) { if (e instanceof Bad) res = null; else throw e; }
    liveOf.set(name, res);
    return res;
  };
  /** `s` is a literal store whose value no non-compare read can see. */
  const deadStore = (s: Stmt): boolean => {
    if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident" || s.expr.value.k !== "lit" || s.expr.target.name === disc) return false;
    const l = live(s.expr.target.name);
    return l !== null && !l.has(s);
  };
  const storesOf = (l: readonly Stmt[], name: string, out: Stmt[] = []): Stmt[] => {
    for (const x of l) { if (x.k === "expr" && x.expr.k === "assign" && x.expr.target.k === "ident" && x.expr.target.name === name) out.push(x); if (x.k !== "func") for (const k of kids(x).lists) storesOf(k, name, out); }
    return out;
  };
  const deadTemp = (name: string): boolean => live(name) !== null && storesOf(before, name).every(deadStore);

  const values = new Set<string>([OTHER]);
  // A register with exactly one store, a literal, made earlier in a list
  // that encloses the site: its value at every read inside the site.
  const consts = new Map<string, string | null>();
  const constOf = (name: string): string | null => {
    if (consts.has(name)) return consts.get(name)!;
    let v: string | null = null;
    const u = fnUses(fnBody, name);
    if (isRegisterName(name) && u.writes === 1 && u.nested === 0) {
      const find = (l: readonly Stmt[]): boolean => {
        for (let k = 0; k < l.length; k++) {
          const s = l[k]!;
          if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === name) {
            if (s.expr.value.k === "lit" && contains(l.slice(k + 1), before)) v = s.expr.value.text;
            return true;
          }
          if (kids(s).lists.some(find)) return true;
        }
        return false;
      };
      find(fnBody);
    }
    consts.set(name, v);
    return v;
  };
  const keyOf = (e: Expr, env: Map<string, string>): string | null => (e.k === "lit" ? e.text : e.k === "ident" && env.has(e.name) ? env.get(e.name)! : e.k === "ident" ? constOf(e.name) : null);
  const fb = freeNames(before);
  const fa = freeNames(after);
  for (const n of fa) if (!fb.has(n)) return { ok: false, reason: `free name ${n} introduced` };
  for (const n of fb) if (!fa.has(n) && !deadTemp(n) && constOf(n) === null) return { ok: false, reason: `free name ${n} lost` };

  const isD = (e: Expr): boolean => e.k === "ident" && e.name === disc && e.global !== true;
  const testOf = (t: Expr, env: Map<string, string>): string | null => {
    if (t.k !== "bin" || (t.op !== "===" && t.op !== "!==")) return null;
    if (isD(t.right)) return keyOf(t.left, env);
    if (isD(t.left)) return keyOf(t.right, env);
    return null;
  };
  const gather = (l: readonly Stmt[]): void => {
    for (const s of l) {
      if (s.k === "expr" && s.expr.k === "assign" && s.expr.value.k === "lit") values.add(s.expr.value.text);
      if (s.k === "if" && s.test.k === "bin") { if (s.test.left.k === "lit") values.add(s.test.left.text); if (s.test.right.k === "lit") values.add(s.test.right.text); }
      if (s.k === "switch") for (const c of s.cases) if (c.test !== null && c.test.k === "lit") values.add(c.test.text);
      for (const k of kids(s).lists) gather(k);
    }
  };
  gather(before);
  gather(after);

  // A literal store `t = K` that some other read can see (a live case-constant
  // temp, which the raise moves into its own arm or copies into the later
  // ones) is lazy: it enters the trace only when an atom reads `t`, is
  // forgotten when an atom overwrites `t` or the path leaves the function, and
  // is flushed at any other completion -- unless every read of `t` lies in
  // the site and no loop encloses the site, so nothing after it can see `t`.
  // Sound because `t` is an uncaptured register (only a statement naming it
  // can see it) and the site is under no `try` (an atom that throws leaves
  // the function, where `t` is gone).
  type Encl = { readonly inTry: boolean; readonly inLoop: boolean };
  const enclosing = (l: readonly Stmt[], e: Encl): Encl | null => {
    if (l === before) return e;
    for (const s of l) {
      if (s.k === "func" || s.k === "classdecl") continue;
      const { lists, loopLike } = kids(s);
      for (const k of lists) { const t = enclosing(k, { inTry: e.inTry || s.k === "try", inLoop: e.inLoop || (loopLike && s.k !== "switch") }); if (t !== null) return t; }
    }
    return null;
  };
  const encl = enclosing(fnBody, { inTry: false, inLoop: false });
  const lazyOk = encl !== null && !encl.inTry;
  // Every read of `n` outside the site comes after a plain store of `n` in
  // its own list, with the site not in between (and no loop around the
  // site): nothing the site leaves in `n` is ever seen.
  const ownOf = (s: Stmt): Stmt | null => {
    switch (s.k) {
      case "if": return { ...s, then: [], else: [] };
      case "switch": return { ...s, cases: s.cases.map((c) => ({ test: c.test, body: [] })) };
      case "labeled": case "try": return null;
      case "while": case "do-while": case "for": case "for-in": case "for-of": return s;
      default: return s;
    }
  };
  const deadAfter = new Map<string, boolean>();
  const siteLocal = (n: string): boolean => {
    if (encl === null || encl.inLoop) return false;
    let v = deadAfter.get(n);
    if (v !== undefined) return v;
    const ok = (l: readonly Stmt[]): boolean => {
      if (l === before) return true;
      let cover = false;
      for (const s of l) {
        if (s.k === "func" || s.k === "classdecl") continue;
        if (contains([s], before)) { cover = false; if (!kids(s).lists.every(ok)) return false; continue; }
        const own = ownOf(s);
        const loop = s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of";
        if (own !== null && identUses([own], n).reads > 0 && !(cover && !loop)) return false;
        if (own !== null && !loop && !cover && identUses([own], n).reads === 0 && s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === n) cover = true;
        if (!cover && !kids(s).lists.every(ok)) return false;
      }
      return true;
    };
    v = ok(fnBody);
    deadAfter.set(n, v);
    return v;
  };
  // Under a `try` a store is lazy only for a register no read outside the
  // site can see (`siteLocal`, which also rules out an enclosing loop): a
  // throwing atom then reaches a handler, finaliser and continuation that all
  // overwrite the register before reading it, so the moved store is invisible.
  const lazyStore = (s: Stmt): s is Stmt & { k: "expr" } => s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.value.k === "lit" && s.expr.target.name !== disc && isRegisterName(s.expr.target.name) && fnUses(fnBody, s.expr.target.name).nested === 0 && (lazyOk || (encl !== null && siteLocal(s.expr.target.name)));
  const flush = (r: Run, reads: readonly Stmt[] | null): void => {
    for (const n of [...r.pending.keys()].sort()) {
      if (reads === null && siteLocal(n)) { r.pending.delete(n); continue; }
      const u = reads === null ? null : identUses(reads, n);
      if (u === null || u.reads > 0) r.trace.push(r.pending.get(n)!);
      if (u === null || u.reads + u.writes > 0) r.pending.delete(n);
    }
  };
  const atom = (s: Stmt, r: Run, env: Map<string, string>): Completion => {
    if (badAtom(s, site, false)) throw new Refuse("atom jumps inside the site");
    flush(r, [s]);
    if (r.tested && identUses([s], disc).writes > 0) r.dirty = true;
    for (const n of [...env.keys()]) if (identUses([s], n).writes > 0) env.delete(n);
    r.trace.push(strip(s));
    return exits(s) ? { k: "exit" } : NORMAL;
  };
  // An `if` on something other than `d` whose arms jump inside the site or
  // test `d`: both arms are explored, the outcome taken from the run's
  // choice list (the same list drives `before` and `after`, and the test
  // itself is a trace entry, so both sides see the same state at it).
  const mustFork = (s: Stmt & { k: "if" }): boolean => anyJump([...s.then, ...s.else]) || identUses([s.then, s.else].flat(), disc).reads > 0;
  const choose = (r: Run, n: number): number => {
    if (r.pos === r.choices.length) r.choices.push([0, n]);
    const c = r.choices[r.pos++]!;
    if (c[1] !== n) throw new Refuse("forked paths differ");
    return c[0];
  };
  const test = (r: Run): void => { if (r.dirty) throw new Refuse("discriminant re-read after a write"); r.tested = true; };

  const exec = (list: readonly Stmt[], r: Run, env: Map<string, string>, inSwitch: boolean): Completion => {
    for (const s of list) {
      const c = step(s, r, env, inSwitch);
      if (c.k !== "normal") return c;
    }
    return NORMAL;
  };
  const step = (s: Stmt, r: Run, env: Map<string, string>, inSwitch: boolean): Completion => {
    switch (s.k) {
      case "expr":
        if (s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.value.k === "lit" && deadStore(s)) { env.set(s.expr.target.name, s.expr.value.text); return NORMAL; }
        if (lazyStore(s) && s.expr.k === "assign" && s.expr.target.k === "ident") { env.set(s.expr.target.name, s.expr.value.k === "lit" ? s.expr.value.text : ""); r.pending.set(s.expr.target.name, strip(s)); return NORMAL; }
        return atom(s, r, env);
      case "if": {
        const k = testOf(s.test, env);
        if (k === null && mustFork(s)) {
          if (identUses([{ k: "expr", expr: s.test }], disc).reads > 0 && r.dirty) throw new Refuse("discriminant re-read after a write");
          flush(r, [{ k: "expr", expr: s.test }]);
          r.trace.push(`?${strip(s.test)}`);
          return exec(choose(r, 2) === 1 ? s.then : s.else, r, env, inSwitch);
        }
        if (k === null) return atom(s, r, env);
        test(r);
        const hit = k === r.v;
        return exec(hit === (s.test.k === "bin" && s.test.op === "===") ? s.then : s.else, r, env, inSwitch);
      }
      case "labeled": {
        const c = exec(s.body, r, env, inSwitch);
        return c.k === "break" && c.label === s.label ? NORMAL : c;
      }
      case "break": case "continue":
        if (s.k === "break" && s.label === null && !inSwitch) throw new Refuse("bare break outside a site switch");
        return { k: s.k, label: s.label };
      case "return": case "throw":
        atom(s, r, env);
        return { k: "exit" };
      case "switch": {
        if (!isD(s.disc) && !anyJump(s.cases.flatMap((c) => c.body))) return atom(s, r, env);
        if (!isD(s.disc)) {
          // another switch that jumps inside the site: every entry point
          // (each case, and "none" when there is no default) is explored
          if (identUses([{ k: "expr", expr: s.disc }], disc).reads > 0 && r.dirty) throw new Refuse("discriminant re-read after a write");
          flush(r, [{ k: "expr", expr: s.disc }]);
          r.trace.push(`?sw${strip(s.disc)}${strip(s.cases.map((c) => c.test))}`);
          const hasDefault = s.cases.some((c) => c.test === null);
          const at = choose(r, s.cases.length + (hasDefault ? 0 : 1));
          for (let i = at; i < s.cases.length; i++) {
            const c = exec(s.cases[i]!.body, r, env, true);
            if (c.k === "break" && c.label === null) return NORMAL;
            if (c.k !== "normal") return c;
          }
          return NORMAL;
        }
        test(r);
        let at = -1;
        for (let i = 0; i < s.cases.length; i++) {
          const t = s.cases[i]!.test;
          if (t === null) continue;
          if (t.k !== "lit") throw new Refuse("non-literal case");
          if (t.text === r.v) { at = i; break; }
        }
        if (at < 0) at = s.cases.findIndex((c) => c.test === null);
        if (at < 0) return NORMAL;
        for (let i = at; i < s.cases.length; i++) {
          const c = exec(s.cases[i]!.body, r, env, true);
          if (c.k === "break" && c.label === null) return NORMAL;
          if (c.k !== "normal") return c;
        }
        return NORMAL;
      }
      default:
        return atom(s, r, env);
    }
  };
  try {
    let budget = 512;
    for (const v of values) {
      // enumerate every outcome sequence of the forked tests, depth first
      let choices: [number, number][] = [];
      for (;;) {
        if (--budget < 0) throw new Refuse("too many paths");
        const rb: Run = { v, trace: [], tested: false, dirty: false, choices: [...choices], pos: 0, pending: new Map() };
        const cb = exec(before, rb, new Map(), false);
        if (cb.k !== "exit") flush(rb, null);
        const ra: Run = { v, trace: [], tested: false, dirty: false, choices: [...rb.choices], pos: 0, pending: new Map() };
        const ca = exec(after, ra, new Map(), false);
        if (ca.k !== "exit") flush(ra, null);
        if (ra.pos !== rb.pos || strip(cb) !== strip(ca) || rb.trace.length !== ra.trace.length || rb.trace.some((t, i) => t !== ra.trace[i])) {
          return { ok: false, reason: `path for ${v === OTHER ? "no case" : v} differs` };
        }
        choices = rb.choices.slice(0, rb.pos);
        while (choices.length > 0 && choices[choices.length - 1]![0] === choices[choices.length - 1]![1] - 1) choices.pop();
        if (choices.length === 0) break;
        const last = choices[choices.length - 1]!;
        choices[choices.length - 1] = [last[0] + 1, last[1]];
      }
    }
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, reason: e.message };
    throw e;
  }
  return { ok: true };
}
