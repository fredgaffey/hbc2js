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

interface Run { readonly v: string; readonly trace: string[]; tested: boolean; dirty: boolean }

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
  if (identUses(fnBody, disc).nested !== 0) return { ok: false, reason: "discriminant is captured by a closure" };
  const site = labelsIn(after, labelsIn(before, new Set()));
  // A temp store `t = K` is skipped only when no other read of `t` can see
  // it: every statement that itself reads `t` (child lists aside) must sit
  // right after a store to `t` that does not read `t`, and no loop head may
  // mention `t` (it is re-read after the body).
  const deadTemps = new Map<string, boolean>();
  const deadTemp = (name: string): boolean => {
    if (deadTemps.has(name)) return deadTemps.get(name)!;
    const reads = (s: Stmt): number => identUses([s], name).reads;
    const shallow = (s: Stmt): Stmt | null => {
      if (s.k === "if") return { ...s, then: [], else: [] };
      if (s.k === "switch") return { ...s, cases: s.cases.map((c) => ({ test: c.test, body: [] })) };
      if (s.k === "labeled" || s.k === "func" || s.k === "classdecl") return { k: "comment", text: "" };
      if (s.k === "try") return { ...s, block: [], handler: [], finalizer: [] };
      if (s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of") return identUses([{ ...s, body: [] } as Stmt], name).reads + identUses([{ ...s, body: [] } as Stmt], name).writes > 0 ? null : { k: "comment", text: "" };
      return s;
    };
    const scan = (l: readonly Stmt[]): boolean => l.every((s, k) => {
      const own = shallow(s);
      if (own === null) return false;
      if (reads(own) > 0) {
        const p = l[k - 1];
        if (p === undefined || p.k !== "expr" || p.expr.k !== "assign" || p.expr.target.k !== "ident" || p.expr.target.name !== name || reads(p) > 0) return false;
      }
      return s.k === "func" || kids(s).lists.every(scan);
    });
    const ok = isRegisterName(name) && identUses(fnBody, name).nested === 0 && scan(fnBody);
    deadTemps.set(name, ok);
    return ok;
  };

  const values = new Set<string>([OTHER]);
  // A register with exactly one store, a literal, made earlier in a list
  // that encloses the site: its value at every read inside the site.
  const consts = new Map<string, string | null>();
  const constOf = (name: string): string | null => {
    if (consts.has(name)) return consts.get(name)!;
    let v: string | null = null;
    const u = identUses(fnBody, name);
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
    if (t.k !== "bin" || t.op !== "===") return null;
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

  const atom = (s: Stmt, r: Run): void => {
    if (badAtom(s, site, false)) throw new Refuse("atom jumps inside the site");
    if (r.tested && identUses([s], disc).writes > 0) r.dirty = true;
    r.trace.push(strip(s));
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
        if (s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.value.k === "lit" && deadTemp(s.expr.target.name)) { env.set(s.expr.target.name, s.expr.value.text); return NORMAL; }
        atom(s, r);
        return NORMAL;
      case "if": {
        const k = testOf(s.test, env);
        if (k === null) { atom(s, r); return NORMAL; }
        test(r);
        return exec(k === r.v ? s.then : s.else, r, env, inSwitch);
      }
      case "labeled": {
        const c = exec(s.body, r, env, inSwitch);
        return c.k === "break" && c.label === s.label ? NORMAL : c;
      }
      case "break": case "continue":
        if (s.k === "break" && s.label === null && !inSwitch) throw new Refuse("bare break outside a site switch");
        return { k: s.k, label: s.label };
      case "return": case "throw":
        atom(s, r);
        return { k: "exit" };
      case "switch": {
        if (!isD(s.disc)) { atom(s, r); return NORMAL; }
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
        atom(s, r);
        return NORMAL;
    }
  };
  try {
    for (const v of values) {
      const rb: Run = { v, trace: [], tested: false, dirty: false };
      const ra: Run = { v, trace: [], tested: false, dirty: false };
      const cb = exec(before, rb, new Map(), false);
      const ca = exec(after, ra, new Map(), false);
      if (strip(cb) !== strip(ca) || rb.trace.length !== ra.trace.length || rb.trace.some((t, i) => t !== ra.trace[i])) {
        return { ok: false, reason: `path for ${v === OTHER ? "no case" : v} differs` };
      }
    }
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, reason: e.message };
    throw e;
  }
  return { ok: true };
}
