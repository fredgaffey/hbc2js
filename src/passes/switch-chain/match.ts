// switch-chain matcher -- docs/specs/passes/10-switch-raise.md section 4a
// (S2, the compare-chain raise, done at stage B instead of behind F13).
//
// Four rules, tried in this order on one statement list; the driver rescans
// after every accepted site (innermost lists first), so a source `switch`
// that hermesc lowered to a `JStrictEqual` chain inside a labelled-block nest
// is raised in several small, separately checked steps:
//
//   C1  `[t = K;] if (K === d) A [else ...]` x n (n >= 2, one local `d`)
//       -> `switch (d) { case K: A ... default: D }`.
//   C3  `switch (d) { ...; default: switch (d) { X } }` -> one flat switch.
//   C2  `Lk: { P; switch (d) { ... break Lk ... } } T` (T a segment ending in
//       a labelled break) -> `P; switch (d) { ...; case ...: T }`: the
//       arms that reached `T` move last and fall through into it.
//   C4  `Lk: { ...; switch (d) { ... break Lk; } }` -> `break;`, and the
//       label is dropped once nothing names it.
//
// Every rule is a pure function of the list; `check.ts` re-derives the
// result's meaning independently (per-value path execution) and never calls
// into this file.
import type { Expr, Stmt } from "../ast.ts";
import { identUses, isRegisterName, stmtLists } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";

type SwitchCase = { readonly test: Expr | null; readonly body: readonly Stmt[] };
type SwitchStmt = Extract<Stmt, { k: "switch" }>;

export interface ChainSite {
  readonly rule: "C1" | "C2" | "C3" | "C4";
  readonly disc: string;
  readonly after: readonly Stmt[];
}
export type ChainMatch = Match<readonly Stmt[], ChainSite>;

const isJump = (s: Stmt | undefined): boolean => s !== undefined && (s.k === "break" || s.k === "continue" || s.k === "return" || s.k === "throw");
/** The list cannot complete normally: it ends in a jump, an `if` whose arms
 *  both cannot, or a `switch` with a default that nothing `break`s out of
 *  and whose last arm cannot. */
function endsAbrupt(b: readonly Stmt[]): boolean {
  const s = b[b.length - 1];
  if (s === undefined) return false;
  if (isJump(s)) return true;
  if (s.k === "if") return endsAbrupt(s.then) && endsAbrupt(s.else);
  if (s.k === "switch") {
    const last = s.cases[s.cases.length - 1];
    return s.cases.some((c) => c.test === null) && last !== undefined && endsAbrupt(last.body) && s.cases.every((c) => countBreaks(c.body, null) === 0);
  }
  return false;
}
const BRK: Stmt = { k: "break", label: null };

/** Child statement lists of `s` (nested functions excluded), and whether a
 *  bare `break` inside them is captured by `s` itself. */
export function childLists(s: Stmt): { lists: readonly (readonly Stmt[])[]; capturesBreak: boolean } {
  switch (s.k) {
    case "if": return { lists: [s.then, s.else], capturesBreak: false };
    case "labeled": return { lists: [s.body], capturesBreak: false };
    case "while": case "do-while": case "for": case "for-in": case "for-of": return { lists: [s.body], capturesBreak: true };
    case "switch": return { lists: s.cases.map((c) => c.body), capturesBreak: true };
    case "try": return { lists: [s.block, s.handler, ...(s.finalizer ? [s.finalizer] : [])], capturesBreak: false };
    default: return { lists: [], capturesBreak: false };
  }
}

/** Number of `break label` (label null: only breaks not captured by a nested
 *  loop/switch) inside `stmts`. */
export function countBreaks(stmts: readonly Stmt[], label: string | null): number {
  let n = 0;
  for (const s of stmts) {
    if (s.k === "break" && s.label === label) n++;
    const { lists, capturesBreak } = childLists(s);
    if (label === null && capturesBreak) continue;
    for (const l of lists) n += countBreaks(l, label);
  }
  return n;
}

function declaredNames(stmts: readonly Stmt[]): string[] | null {
  const out: string[] = [];
  for (const s of stmts) {
    if (s.k === "decl") out.push(...s.names);
    else if (s.k === "init") out.push(s.name);
    else if (s.k === "func" || s.k === "classdecl") return null;
  }
  return out;
}

const KEY_RE = /^(?:-?\d[\d.e+-]*|"(?:[^"\\]|\\.)*"|true|false|null)$/;
const isKey = (e: Expr): boolean => e.k === "lit" && KEY_RE.test(e.text) && e.text !== "NaN";

/** A discriminant the chain may re-read freely: a non-global local, never
 *  captured by a closure (so no call can write it), not a generator shim. */
export function localDisc(e: Expr, fnBody: readonly Stmt[]): string | null {
  if (e.k !== "ident" || e.global === true || e.name.startsWith("__")) return null;
  const name = e.name;
  const declared = isRegisterName(name) || fnBody.some((s) => (s.k === "decl" && s.names.includes(name)) || (s.k === "init" && s.name === name));
  if (!declared) return null;
  return fnUses(fnBody, name).nested === 0 ? name : null;
}

/** `identUses(fnBody, name)`, memoised per body (by identity; bodies are
 *  immutable) — the matcher asks it for every `if` test operand of every
 *  list, and each uncached ask is a walk of the whole function. */
const fnUsesMemo = new WeakMap<readonly Stmt[], Map<string, ReturnType<typeof identUses>>>();
export function fnUses(fnBody: readonly Stmt[], name: string): ReturnType<typeof identUses> {
  let m = fnUsesMemo.get(fnBody);
  if (m === undefined) fnUsesMemo.set(fnBody, (m = new Map()));
  let u = m.get(name);
  if (u === undefined) m.set(name, (u = identUses(fnBody, name)));
  return u;
}

/** `X === d` / `d === X`: the compared operand and the discriminant. */
function discTest(test: Expr, fnBody: readonly Stmt[]): { d: string; other: Expr } | null {
  if (test.k !== "bin" || test.op !== "===") return null;
  const l = localDisc(test.left, fnBody);
  const r = localDisc(test.right, fnBody);
  if (r !== null && (test.left.k === "lit" || test.left.k === "ident")) return { d: r, other: test.left };
  if (l !== null && (test.right.k === "lit" || test.right.k === "ident")) return { d: l, other: test.right };
  return null;
}

/** The statement with its child statement lists emptied: what it reads
 *  itself. `null` for a loop whose head mentions the name at all (a head is
 *  re-evaluated after the body, so no sibling store can cover it). */
function ownPart(s: Stmt, t: string): Stmt | null {
  switch (s.k) {
    case "if": return { ...s, then: [], else: [] };
    case "labeled": return { ...s, body: [] };
    case "try": return { ...s, block: [], handler: [], finalizer: [] };
    case "switch": return { ...s, cases: s.cases.map((c) => ({ test: c.test, body: [] })) };
    case "while": case "do-while": case "for": case "for-in": case "for-of": {
      const head = { ...s, body: [] } as Stmt;
      return identUses([head], t).reads + identUses([head], t).writes > 0 ? null : head;
    }
    case "func": case "classdecl": return null;
    default: return s;
  }
}

/** The stores of `t` that reach position `k` of `l` (walking back along
 *  the straight line, through labelled blocks via their exits), or `null`
 *  when some path is not understood. `"entry"` = the walk reached the start
 *  of `l` without a store. */
function reaching(l: readonly Stmt[], k: number, t: string): Stmt[] | "entry" | null {
  for (let p = k - 1; p >= 0; p--) {
    const s = l[p]!;
    const u = identUses([s], t);
    if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === t) {
      return identUses([{ k: "expr", expr: s.expr.value }], t).reads > 0 ? null : [s];
    }
    if (u.writes === 0) {
      if (s.k !== "labeled" || countBreaks([s], s.label) === 0) continue;
    }
    if (s.k !== "labeled") return null;
    // into the block: its normal end and every `break label` that reaches here
    const defs: Stmt[] = [];
    let entry = false;
    const add = (r: Stmt[] | "entry" | null, top: boolean): boolean => {
      if (r === null || (r === "entry" && !top)) return false;
      if (r === "entry") entry = true; else defs.push(...r);
      return true;
    };
    if (!endsAbrupt(s.body) && !add(reaching(s.body, s.body.length, t), true)) return null;
    const walk = (m: readonly Stmt[], path: Path): boolean => m.every((x, q) => {
      if (x.k === "break" && x.label === s.label && !add(climb(path, m, q, t), true)) return false;
      return x.k === "func" || x.k === "classdecl" || childLists(x).lists.every((c) => walk(c, [...path, [m, q]]));
    });
    if (!walk(s.body, [])) return null;
    if (!entry) return defs;
    const before = reaching(l, p, t);
    if (before === null) return null;
    return before === "entry" ? (defs.length > 0 ? defs : "entry") : [...defs, ...before];
  }
  return "entry";
}

type Path = readonly (readonly [readonly Stmt[], number])[];
/** `reaching`, continued out of `if` arms, labelled blocks and `switch`
 *  cases (entered from the head or by fall-through) along `path`, the
 *  enclosing (list, index) pairs; `"entry"` = the top of `path` was hit. */
function climb(path: Path, m: readonly Stmt[], q: number, t: string): Stmt[] | "entry" | null {
  const r = reaching(m, q, t);
  if (r !== "entry" || path.length === 0) return r;
  const [pl, pq] = path[path.length - 1]!;
  const ps = pl[pq]!;
  const up = path.slice(0, -1);
  const headUses = (e: Expr): number => identUses([{ k: "expr", expr: e }], t).writes;
  if (ps.k === "labeled") return climb(up, pl, pq, t);
  if (ps.k === "if") return headUses(ps.test) > 0 ? null : climb(up, pl, pq, t);
  if (ps.k === "switch") {
    if (headUses(ps.disc) > 0) return null;
    const head = climb(up, pl, pq, t);
    const ci = ps.cases.findIndex((c) => c.body === m);
    const prev = ps.cases[ci - 1];
    if (head === null || ci < 0) return null;
    if (prev === undefined || endsAbrupt(prev.body)) return head;
    const fall = climb([...up, [pl, pq]], prev.body, prev.body.length, t);
    if (fall === null) return null;
    if (fall === "entry" || head === "entry") return fall === head ? "entry" : null;
    return [...fall, ...head];
  }
  return null;
}

/** A constant temp whose literal stores reach only compares `t === d`:
 *  every other read of `t` in the function is reached only by stores of a
 *  non-literal, so dropping the chain's `t = K` stores is sound. */
/** `compareOnlyTemp` is a whole-function walk, asked once per chain link;
 *  pure in (body, name, store, link), so memoised per body identity. The link
 *  is part of the key: only the link's own compare is consumed, so one store
 *  paired with two links can have two answers. */
const compareOnlyMemo = new WeakMap<readonly Stmt[], Map<string, Map<Stmt, Map<Stmt, boolean>>>>();
export function compareOnlyTemp(fnBody: readonly Stmt[], t: string, d: string, store: Stmt, link: Stmt): boolean {
  let byName = compareOnlyMemo.get(fnBody);
  if (byName === undefined) compareOnlyMemo.set(fnBody, (byName = new Map()));
  let byStore = byName.get(`${t}\0${d}`);
  if (byStore === undefined) byName.set(`${t}\0${d}`, (byStore = new Map()));
  let byLink = byStore.get(store);
  if (byLink === undefined) byStore.set(store, (byLink = new Map()));
  let v = byLink.get(link);
  if (v === undefined) byLink.set(link, (v = compareOnlyTempUncached(fnBody, t, d, store, link)));
  return v;
}

/** `store` (a literal store of `t`) reaches no read of `t` outside `arm`
 *  but the compares: the store can travel with `arm` alone. */
export function armOnlyTemp(fnBody: readonly Stmt[], t: string, d: string, store: Stmt, link: Stmt, arm: readonly Stmt[]): boolean {
  return compareOnlyTempUncached(fnBody, t, d, store, link, new Set(arm));
}

function compareOnlyTempUncached(fnBody: readonly Stmt[], t: string, d: string, store: Stmt, link: Stmt, skip?: ReadonlySet<Stmt>): boolean {
  if (!isRegisterName(t) || fnUses(fnBody, t).nested !== 0) return false;
  const isT = (e: Expr): boolean => e.k === "ident" && e.name === t;
  // only `t === d` is consumed by the raise; `t === x` for any other x reads
  // the stored constant (an inner switch reusing it; hunt4-1214, fixture 1030);
  // and only the link's own compare `link` -- a later `t === d` outside the
  // chain (a second switch on `d` reusing the register) reads the stored
  // constant too (hunte-1214, fixture 1180)
  const isD = (e: Expr): boolean => e.k === "ident" && e.name === d && e.global !== true;
  const visit = (l: readonly Stmt[], path: Path): boolean => l.every((s, k) => {
    if (s.k === "func" || s.k === "classdecl" || skip?.has(s) === true) return true;
    const own = ownPart(s, t);
    if (own === null) return false;
    if (identUses([own], t).reads > 0 && !(s === link && s.k === "if" && s.test.k === "bin" && (s.test.op === "===" || s.test.op === "!==") && ((isT(s.test.left) && isD(s.test.right)) || (isD(s.test.left) && isT(s.test.right))))) {
      const defs = climb(path, l, k, t);
      if (defs === null) return false;
      // "entry": the function start, where `t` holds no store of ours
      if (defs !== "entry" && defs.some((d) => d === store)) return false;
    }
    return childLists(s).lists.every((c) => visit(c, [...path, [l, k]]));
  });
  if (!visit(fnBody, [])) return false;
  return true;
}

/** `t` is written exactly once in the function, `t = K` at the top level of
 *  some list, and `site` lies inside a statement after that store in the same
 *  list -- so every read of `t` in `site` sees `K` (hermesc hoists a loop's
 *  case constants this way). The store itself is kept. */
export function constRegister(fnBody: readonly Stmt[], t: string, site: readonly Stmt[]): Expr | null {
  if (!isRegisterName(t)) return null;
  const u = fnUses(fnBody, t);
  if (u.writes !== 1 || u.nested !== 0) return null;
  for (const l of stmtLists(fnBody)) {
    const k = l.findIndex((s) => s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === t);
    if (k < 0) continue;
    const st = l[k]!;
    if (st.k !== "expr" || st.expr.k !== "assign" || !isKey(st.expr.value)) return null;
    const after = l.slice(k + 1);
    return after === site || stmtLists(after).includes(site) ? st.expr.value : null;
  }
  return null;
}

interface Link { readonly key: Expr; readonly body: readonly Stmt[] }

/** C1 on `list` from index `i`. */
const MAX_COPIES = 8;
function chainAt(list: readonly Stmt[], i: number, fnBody: readonly Stmt[], minLinks = 2): { disc: string; repl: readonly Stmt[] } | null {
  let d: string | null = null;
  const links: Link[] = [];
  let dflt: readonly Stmt[] | null = null;
  let consumedTo = -1; // exclusive end of what the switch replaces in `list`
  let cur = list;
  let j = i;
  let spine = false;
  // statements between links: they run for every value not matched so far,
  // so they are copied to the head of every later arm and the default
  let pending: Stmt[] = [];
  let copies = 0;
  let inverted = false;
  for (;;) {
    // the segment before the link's test: expression statements, one of
    // which may be the constant temp's store `t = K`; the rest are carried
    const seg: Stmt[] = [];
    let k = j;
    for (; k < cur.length && seg.length < 3 && cur[k]!.k === "expr"; k++) seg.push(cur[k]!);
    const s = cur[k];
    const temps = new Map<string, Expr>();
    let tempStore: Stmt | undefined;
    let carry: Stmt[] = seg;
    if (s !== undefined && s.k === "if" && s.test.k === "bin") {
      const tn = [s.test.left, s.test.right].find((e) => e.k === "ident" && isRegisterName(e.name) && seg.some((x) => identUses([x], e.name).writes > 0));
      if (tn !== undefined && tn.k === "ident") {
        const touch = seg.filter((x) => identUses([x], tn.name).reads + identUses([x], tn.name).writes > 0);
        const st = touch[0]!;
        if (touch.length === 1 && st.k === "expr" && st.expr.k === "assign" && st.expr.target.k === "ident" && st.expr.target.name === tn.name && isKey(st.expr.value)) {
          temps.set(tn.name, st.expr.value);
          tempStore = st;
          carry = seg.filter((x) => x !== st);
        }
      }
    }
    // carried statements before the first link stay where they are: the
    // chain starts at a later index
    const leadCarry = links.length === 0 && carry.length > 0;
    let key: Expr | null = null;
    // a live temp (read again besides its compare): its store is kept, at the
    // head of its own arm ("arm") or carried into every later arm ("carry")
    let liveStore: "arm" | "carry" | null = null;
    if (s !== undefined && s.k === "if") {
      const t = discTest(s.test.k === "bin" && s.test.op === "!==" ? { ...s.test, op: "===" } : s.test, fnBody);
      if (t !== null && (d === null || t.d === d) && t.d !== (t.other.k === "ident" ? t.other.name : "")) {
        if (isKey(t.other)) key = t.other;
        else if (t.other.k === "ident" && !temps.has(t.other.name)) key = constRegister(fnBody, t.other.name, list);
        else if (t.other.k === "ident" && temps.has(t.other.name) && temps.size === 1) {
          if (tempStore !== undefined && compareOnlyTemp(fnBody, t.other.name, t.d, tempStore, s)) key = temps.get(t.other.name)!;
          else if (tempStore !== undefined) {
            key = temps.get(t.other.name)!;
            const arm = s.test.k === "bin" && s.test.op === "!==" ? cur.slice(k + 1) : s.then;
            liveStore = armOnlyTemp(fnBody, t.other.name, t.d, tempStore, s, arm) ? "arm" : "carry";
          }
        }
        if (key !== null && temps.size > 0 && !(temps.size === 1 && t.other.k === "ident" && temps.has(t.other.name))) key = null;
        if (key !== null && s.else.length === 0 && !endsAbrupt(s.then)) key = null;
        if (key !== null && s.test.k === "bin" && s.test.op === "!==" && s.else.length > 0) key = null;
        // a carried statement must not touch `d` or a temp of this link
        if (leadCarry) key = null;
        if (key !== null && carry.some((c) => identUses([c], t.d).writes > 0 || [...temps.keys()].some((n) => identUses([c], n).reads + identUses([c], n).writes > 0))) key = null;
        if (key !== null && carry.length > 0 && (copies += carry.length * 2) > MAX_COPIES) key = null;
        if (key !== null && liveStore === "carry" && (copies += 2) > MAX_COPIES) key = null;
        if (key !== null) d = t.d;
      }
    }
      if (key === null || s === undefined || s.k !== "if") {
      // the chain ends: `cur[j..]` is the default
      dflt = [...pending, ...cur.slice(j)];
      if (!spine) consumedTo = cur.length;
      break;
    }
    pending = [...pending, ...(liveStore === "carry" ? seg : carry)];
    const own: Stmt[] = liveStore === "arm" && tempStore !== undefined ? [tempStore] : [];
    if (s.test.k === "bin" && s.test.op === "!==") {
      // `if (K !== d) { X } R` (X abrupt): the last link, K -> R, default X
      const rest = cur.slice(k + 1);
      links.push({ key, body: [...pending, ...own, ...rest] });
      dflt = [...pending, ...s.then];
      if (!spine) consumedTo = cur.length;
      inverted = true;
      break;
    }
    links.push({ key, body: [...pending, ...own, ...s.then] });
    if (s.else.length === 0) { j = k + 1; continue; }
    if (!spine) consumedTo = k + 1;
    spine = true;
    cur = s.else;
    j = 0;
  }
  // A flat run of abrupt links straight before a switch on the same `d`
  // becomes that switch's leading cases (they were tested first, and none
  // falls through into the old first arm).
  // An else-spine whose last `else` is `S; switch (d) {...}` (S expression
  // statements, e.g. a try's `__pc = n` marker, the inner switch raised
  // first because lists are visited innermost first) joins the same way;
  // S is carried like `pending`, and a no-match value still runs it.
  let joined: SwitchStmt | null = null;
  if (d !== null && links.length >= 1 && !inverted) {
    let js = j;
    while (js < cur.length && cur[js]!.k === "expr") js++;
    const nx = cur[js];
    const S = cur.slice(j, js);
    const pre = [...pending, ...S];
    if (nx !== undefined && nx.k === "switch" && nx.disc.k === "ident" && nx.disc.name === d && (!spine || js === cur.length - 1) && S.every((x) => identUses([x], d).writes === 0) && (pre.length === 0 || nx.cases.every((c) => endsAbrupt(c.body))) && (S.length === 0 || (copies += S.length * (nx.cases.length + 1)) <= MAX_COPIES)) {
      const cs = nx.cases.map((c) => ({ test: c.test, body: [...pre, ...c.body] }));
      if (pre.length > 0 && !nx.cases.some((c) => c.test === null)) cs.push({ test: null, body: pre });
      joined = { ...nx, cases: cs };
      dflt = [];
      if (!spine) consumedTo = js + 1;
    }
  }
  if (d === null || (links.length < minLinks && joined === null)) return null;
  // A bare `break` inside an arm (or the default) would be captured by the
  // new switch.
  for (const l of links) if (countBreaks(l.body, null) > 0) return null;
  if (countBreaks(dflt, null) > 0) return null;
  if (!spine) {
    // the list tail moves into `default:`: its declarations must not be seen
    // from before it.
    const names = declaredNames(dflt);
    if (names === null) return null;
    if (names.length > 0 && names.some((n) => identUses(list.slice(0, i), n).reads + identUses(list.slice(0, i), n).writes + identUses(list.slice(0, i), n).nested > 0)) return null;
  } else if (declaredNames(dflt) === null) return null;
  if (inverted && !spine) {
    const names = declaredNames(links[links.length - 1]!.body);
    if (names === null || names.length > 0) return null;
  }
  const cases: SwitchCase[] = links.map((l, n) => ({ test: l.key, body: (spine || (inverted && n === links.length - 1)) && !endsAbrupt(l.body) ? [...l.body, BRK] : l.body }));
  if (joined !== null) cases.push(...joined.cases);
  else if (dflt.length > 0) cases.push({ test: null, body: dflt });
  const sw: Stmt = { k: "switch", disc: { k: "ident", name: d }, cases };
  return { disc: d, repl: [...list.slice(0, i), sw, ...list.slice(consumedTo)] };
}

/** `list` lies inside a `try` block, handler or finalizer of `fnBody` (a
 *  throwing statement could let a handler see a register a dropped store
 *  would have set). `null` list not found: treated as under a try. */
function underTry(fnBody: readonly Stmt[], list: readonly Stmt[]): boolean {
  const walk = (l: readonly Stmt[], inTry: boolean): boolean | null => {
    if (l === list) return inTry;
    for (const s of l) {
      if (s.k === "func" || s.k === "classdecl") continue;
      for (const k of childLists(s).lists) { const r = walk(k, inTry || s.k === "try"); if (r !== null) return r; }
    }
    return null;
  };
  return walk(fnBody, false) ?? true;
}

function hasJump(stmts: readonly Stmt[]): boolean {
  return stmts.some((s) => s.k === "break" || s.k === "continue" || (s.k !== "func" && s.k !== "classdecl" && childLists(s).lists.some(hasJump)));
}

/** `body[p]` is a literal store `t = K` to an uncaptured register (not `d`)
 *  that is dead in its arm: walking the arm's statements after it, `t` is
 *  overwritten at top level (by a store not reading it) or the function is
 *  left by a top-level `return`/`throw` before any statement reads `t` or
 *  could jump elsewhere (a break, a continue, falling off the arm's end into
 *  the next arm or past the switch all keep the store). The checker's lazy
 *  stores prove the same drop (section 4a); off under a `try`. */
function deadCopy(body: readonly Stmt[], p: number, d: string, fnBody: readonly Stmt[]): boolean {
  const s = body[p]!;
  if (s.k !== "expr" || s.expr.k !== "assign" || s.expr.target.k !== "ident" || s.expr.value.k !== "lit") return false;
  const t = s.expr.target.name;
  if (t === d || !isRegisterName(t) || fnUses(fnBody, t).nested > 0) return false;
  for (let q = p + 1; q < body.length; q++) {
    const x = body[q]!;
    if (x.k === "expr" && x.expr.k === "assign" && x.expr.target.k === "ident" && x.expr.target.name === t) return identUses([{ k: "expr", expr: x.expr.value }], t).reads === 0;
    if (identUses([x], t).reads > 0 || hasJump([x])) return false;
    if (x.k === "return" || x.k === "throw") return true;
  }
  return false;
}

/** The site's output with dead literal stores dropped from the arms of its
 *  `switch (d)` statements (top level, or inside a kept label). */
function pruneDead(repl: readonly Stmt[], d: string, fnBody: readonly Stmt[], list: readonly Stmt[]): readonly Stmt[] {
  if (underTry(fnBody, list)) return repl;
  const one = (s: Stmt): Stmt => {
    if (s.k === "labeled") return { ...s, body: s.body.map(one) };
    if (s.k !== "switch" || s.disc.k !== "ident" || s.disc.name !== d) return s;
    return { ...s, cases: s.cases.map((c) => ({ test: c.test, body: c.body.filter((_, p) => !deadCopy(c.body, p, d, fnBody)) })) };
  };
  return repl.map(one);
}

/** C3: a default that is nothing but a switch on the same discriminant. */
function flattenAt(list: readonly Stmt[], i: number, fnBody: readonly Stmt[]): { disc: string; repl: readonly Stmt[] } | null {
  const s = list[i]!;
  if (s.k !== "switch") return null;
  const d = localDisc(s.disc, fnBody);
  const last = s.cases[s.cases.length - 1];
  if (d === null || last === undefined || last.test !== null || last.body.length === 0) return null;
  const prev = s.cases[s.cases.length - 2];
  if (prev !== undefined && !endsAbrupt(prev.body)) return null;
  // `default: S; [t = K;] if (K !== d) X; R` (S at most two expression
  // statements): the default is itself a one-link chain on `d`.
  let body = last.body;
  let lead = 0;
  while (lead < 2 && body[lead]?.k === "expr" && body[lead + 1]?.k !== "if") {
    const x = body[lead]!;
    if (x.k === "expr" && x.expr.k === "assign" && isKey(x.expr.value)) break;
    lead++;
  }
  if (body[lead]?.k !== "switch") {
    const r = chainAt(body, lead, fnBody, 1);
    if (r === null || r.disc !== d || r.repl.length !== lead + 1) return null;
    body = r.repl;
  }
  // `default: S; switch (d) {...} T; J` -- S copied to the head of every
  // inner arm, T + J to the end of every inner run that reaches T
  const m = body.findIndex((x) => x.k === "switch");
  const inner = body[m];
  if (inner === undefined || inner.k !== "switch" || inner.disc.k !== "ident" || inner.disc.name !== d) return null;
  const S = body.slice(0, m);
  const rest = body.slice(m + 1);
  const J = rest.length > 0 && isJump(rest[rest.length - 1]) ? rest[rest.length - 1]! : null;
  const T = J === null ? rest : rest.slice(0, -1);
  if (S.some((x) => x.k !== "expr" || identUses([x], d).writes > 0) || T.some((x) => x.k !== "expr")) return null;
  if (S.length > 0 && !inner.cases.every((c) => endsAbrupt(c.body))) return null;
  const tail = J === null ? T : [...T, J];
  const icases: SwitchCase[] = inner.cases.map((c) => ({ test: c.test, body: [...S, ...c.body] }));
  if (tail.length > 0) {
    let n = 0;
    for (let k = 0; k < icases.length; k++) {
      const c = icases[k]!;
      const t = c.body[c.body.length - 1];
      const brk = t !== undefined && t.k === "break" && t.label === null;
      const inside = brk ? c.body.slice(0, -1) : c.body;
      if (countBreaks(inside, null) > 0) return null;
      if (brk || (!endsAbrupt(c.body) && k === icases.length - 1)) { icases[k] = { test: c.test, body: [...inside, ...tail] }; n++; }
    }
    if (n * tail.length > MAX_TAIL + 2) return null;
    if (J === null && rest.length > 0 && s.cases[s.cases.length - 1] !== last) return null;
  } else if (icases.some((c) => countBreaks(c.body, null) > 0) && s.cases[s.cases.length - 1] !== last) return null;
  const sw: Stmt = { ...s, cases: [...s.cases.slice(0, -1), ...icases] };
  return { disc: d, repl: [...list.slice(0, i), sw, ...list.slice(i + 1)] };
}

/** C2 / C4 on the labelled block at `list[i]`. */
function labelAt(list: readonly Stmt[], i: number, fnBody: readonly Stmt[]): { rule: "C2" | "C4"; disc: string; repl: readonly Stmt[] } | null {
  const lab = list[i]!;
  if (lab.k !== "labeled") return null;
  const B = lab.body;
  const dm = dupMerge(list, i, fnBody);
  if (dm !== null) return dm;
  const S = B[B.length - 1];
  if (S === undefined || S.k !== "switch") return null;
  const d = localDisc(S.disc, fnBody);
  if (d === null) return null;
  const L = lab.label;
  const P = B.slice(0, -1);
  const T = list.slice(i + 1);
  const lastT = T[T.length - 1];
  if (lastT !== undefined && lastT.k === "break" && lastT.label !== null) {
    const r = segmentMerge(list, i, L, P, S, T, d);
    if (r !== null) return { rule: "C2", disc: d, repl: r };
  }
  // C4: trailing `break L` in an arm is the switch's own exit.
  let changed = 0;
  const cases = S.cases.map((c) => {
    const t = c.body[c.body.length - 1];
    if (t !== undefined && t.k === "break" && t.label === L) { changed++; return { test: c.test, body: [...c.body.slice(0, -1), BRK] }; }
    return c;
  });
  if (changed === 0) return null;
  // `case a: break; case b: break;` -> `case a: case b: break;`
  for (let k = 0; k + 1 < cases.length; k++) {
    const only = (b: readonly Stmt[]): boolean => b.length === 1 && b[0]!.k === "break" && b[0]!.label === null;
    if (only(cases[k]!.body) && only(cases[k + 1]!.body)) cases[k] = { test: cases[k]!.test, body: [] };
  }
  // a trailing `default: break;` (nothing falls into it) is no default
  const lastCase = cases[cases.length - 1];
  const prevCase = cases[cases.length - 2];
  if (lastCase !== undefined && lastCase.test === null && lastCase.body.length === 1 && lastCase.body[0]!.k === "break" && lastCase.body[0]!.label === null && (prevCase === undefined || endsAbrupt(prevCase.body))) cases.pop();
  const S2: Stmt = { ...S, cases };
  const nb = [...P, S2];
  const names = declaredNames(nb);
  const unwrap = countBreaks(nb, L) === 0 && names !== null && names.length === 0;
  const repl = unwrap ? [...list.slice(0, i), ...nb, ...T] : [...list.slice(0, i), { ...lab, body: nb }, ...T];
  return { rule: "C4", disc: d, repl };
}

/** C2b: `L: { P; switch (d) {...} T; break L; }` with a short `T`: every
 *  run of arms that reaches `T` gets its own copy of `T` and a `break`, every
 *  arm's trailing `break L` becomes `break`, and the label is dropped. */
const MAX_TAIL = 4;
function dupMerge(list: readonly Stmt[], i: number, fnBody: readonly Stmt[]): { rule: "C2"; disc: string; repl: readonly Stmt[] } | null {
  const lab = list[i]!;
  if (lab.k !== "labeled") return null;
  const L = lab.label;
  const B = lab.body;
  const end = B[B.length - 1];
  const m = B.findIndex((x) => x.k === "switch");
  if (m < 0 || end === undefined || end.k !== "break" || end.label !== L || m >= B.length - 2) return null;
  const S = B[m]! as SwitchStmt;
  const d = localDisc(S.disc, fnBody);
  if (d === null) return null;
  const P = B.slice(0, m);
  const T = B.slice(m + 1, -1);
  if (T.some((x) => x.k !== "expr") || countBreaks(P, L) > 0) return null;
  const runs: SwitchCase[][] = [];
  let run: SwitchCase[] = [];
  for (const c of S.cases) { run.push(c); if (endsAbrupt(c.body)) { runs.push(run); run = []; } }
  if (run.length > 0) runs.push(run);
  const tail = (b: readonly Stmt[]): Stmt | undefined => b[b.length - 1];
  const reachesT = (r: SwitchCase[]): boolean => { const t = tail(r[r.length - 1]!.body); return !endsAbrupt(r[r.length - 1]!.body) || (t!.k === "break" && t!.label === null); };
  for (const c of S.cases) {
    const t = tail(c.body);
    const inner = t !== undefined && t.k === "break" && (t.label === L || t.label === null) ? c.body.slice(0, -1) : c.body;
    if (countBreaks(inner, L) > 0 || countBreaks(inner, null) > 0) return null;
  }
  const n = runs.filter(reachesT).length;
  if (n === 0 || n * T.length > MAX_TAIL) return null;
  const cases: SwitchCase[] = runs.flatMap((r) => r.map((c, k) => {
    const t = tail(c.body);
    if (k < r.length - 1) return c;
    if (reachesT(r)) return { test: c.test, body: [...(t !== undefined && t.k === "break" ? c.body.slice(0, -1) : c.body), ...T, BRK] };
    return t !== undefined && t.k === "break" && t.label === L ? { test: c.test, body: [...c.body.slice(0, -1), BRK] } : c;
  }));
  const nb = [...P, { ...S, cases } as Stmt];
  const names = declaredNames(nb);
  const repl = countBreaks(nb, L) === 0 && names !== null && names.length === 0 ? [...list.slice(0, i), ...nb, ...list.slice(i + 1)] : [...list.slice(0, i), { ...lab, body: nb }, ...list.slice(i + 1)];
  return { rule: "C2", disc: d, repl };
}

function segmentMerge(list: readonly Stmt[], i: number, L: string, P: readonly Stmt[], S: SwitchStmt, T: readonly Stmt[], d: string): readonly Stmt[] | null {
  void d;
  if (countBreaks(P, L) > 0 || countBreaks(T, null) > 0) return null;
  const pn = declaredNames(P);
  const tn = declaredNames(T);
  if (pn === null || tn === null || pn.length > 0 || tn.length > 0) return null;
  const keys = S.cases.filter((c) => c.test !== null).map((c) => JSON.stringify(c.test));
  if (new Set(keys).size !== keys.length) return null;
  // runs of fall-through arms
  const runs: SwitchCase[][] = [];
  let run: SwitchCase[] = [];
  for (const c of S.cases) {
    run.push(c);
    if (endsAbrupt(c.body)) { runs.push(run); run = []; }
  }
  if (run.length > 0) runs.push(run);
  const toT = (r: SwitchCase[]): boolean => {
    const t = r[r.length - 1]!.body[r[r.length - 1]!.body.length - 1];
    return !endsAbrupt(r[r.length - 1]!.body) || (t !== undefined && t.k === "break" && (t.label === L || t.label === null));
  };
  for (const r of runs) for (const c of r) {
    const t = c.body[c.body.length - 1];
    const trailing = t !== undefined && t.k === "break" && (t.label === L || t.label === null) ? 1 : 0;
    const inner = trailing === 1 ? c.body.slice(0, -1) : c.body;
    if (countBreaks(inner, L) > 0 || countBreaks(inner, null) > 0) return null;
  }
  const strip = (r: SwitchCase[]): SwitchCase[] => r.map((c, k) => {
    const t = c.body[c.body.length - 1];
    return k === r.length - 1 && t !== undefined && t.k === "break" && (t.label === L || t.label === null) ? { test: c.test, body: c.body.slice(0, -1) } : c;
  });
  const G = runs.filter(toT).map(strip);
  if (G.length === 0) return null;
  const bodied = G.filter((r) => r.some((c) => c.body.length > 0));
  if (bodied.length > 1) return null;
  const empties = G.filter((r) => !r.some((c) => c.body.length > 0));
  const cases: SwitchCase[] = [...runs.filter((r) => !toT(r)).flat(), ...bodied.flat(), ...empties.flat()];
  const lastC = cases[cases.length - 1]!;
  cases[cases.length - 1] = { test: lastC.test, body: [...lastC.body, ...T] };
  return [...list.slice(0, i), ...P, { ...S, cases }];
}

export function match(list: readonly Stmt[], ctx: PassContext): ChainMatch | null {
  const fnBody = ctx.fnBody ?? list;
  const at = { functionIndex: ctx.functionIndex, offset: 0 };
  const hit = (rule: ChainSite["rule"], disc: string, after: readonly Stmt[]): ChainMatch => ({ root: list, nodes: [list], data: { rule, disc, after: pruneDead(after, disc, fnBody, list) }, at });
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    if (s.k === "if" || (s.k === "expr" && s.expr.k === "assign")) {
      const r = chainAt(list, i, fnBody);
      if (r !== null) return hit("C1", r.disc, r.repl);
    }
  }
  for (let i = 0; i < list.length; i++) {
    const r = flattenAt(list, i, fnBody);
    if (r !== null) return hit("C3", r.disc, r.repl);
  }
  for (let i = 0; i < list.length; i++) {
    const r = labelAt(list, i, fnBody);
    if (r !== null) return hit(r.rule, r.disc, r.repl);
  }
  return null;
}
